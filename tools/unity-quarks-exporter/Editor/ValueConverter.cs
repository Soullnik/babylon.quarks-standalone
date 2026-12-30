using System.Collections.Generic;
using UnityEngine;

namespace BabylonQuarks.UnityExporter
{
    /// <summary>
    /// Converts Unity's value/curve/gradient types into the quarks.core function JSON shapes
    /// (ConstantValue / IntervalValue / PiecewiseBezier / ConstantColor / RandomColor / Gradient …)
    /// that QuarksLoader deserializes via GeneratorFromJSON / ColorGeneratorFromJSON.
    /// </summary>
    public static class ValueConverter
    {
        /// <summary>The system being converted, named in warnings.</summary>
        internal static string Owner;

        // ---- scalar value generators -------------------------------------------------------

        public static JToken Constant(float v) => new JObject().Set("type", "ConstantValue").Set("value", v);

        public static JToken Interval(float a, float b) =>
            new JObject().Set("type", "IntervalValue").Set("a", a).Set("b", b);

        /// <summary>Unity MinMaxCurve → a quarks value generator (radians/units unchanged).</summary>
        public static JToken Curve(ParticleSystem.MinMaxCurve c)
        {
            switch (c.mode)
            {
                case ParticleSystemCurveMode.Constant:
                    return Constant(c.constant);
                case ParticleSystemCurveMode.TwoConstants:
                    return Interval(c.constantMin, c.constantMax);
                case ParticleSystemCurveMode.Curve:
                    return Bezier(c.curve, c.curveMultiplier);
                case ParticleSystemCurveMode.TwoCurves:
                    return TwoCurves(c.curveMin, c.curveMax, c.curveMultiplier);
                default:
                    return Constant(c.constant);
            }
        }

        /// <summary>
        /// Random Between Two Curves → RandomBetweenCurves: each particle keeps one mix between the
        /// lower and the upper curve, as Unity rolls it.
        /// </summary>
        /// <param name="cycles">Replays both curves this many times across 0..1, as <see cref="Bezier"/>.</param>
        public static JToken TwoCurves(AnimationCurve min, AnimationCurve max, float multiplier, int cycles = 1) =>
            new JObject()
                .Set("type", "RandomBetweenCurves")
                .Set("curve1", Bezier(min, multiplier, cycles))
                .Set("curve2", Bezier(max, multiplier, cycles));

        /// <summary>
        /// AnimationCurve (0..1 time domain) → PiecewiseBezier via Hermite→Bézier per segment. Unity
        /// holds the first key's value before it and the last key's value after it; a quarks piece
        /// runs to the next one's start, the last to 1, so a curve whose keys stop short of 0 or 1
        /// gets a flat piece there.
        /// </summary>
        /// <param name="cycles">Replays the curve this many times across 0..1 (a sawtooth for frames).</param>
        public static JToken Bezier(AnimationCurve curve, float multiplier, int cycles = 1)
        {
            cycles = Mathf.Max(1, cycles);
            var functions = new JArray();
            Keyframe[] keys = curve != null ? curve.keys : null;

            if (keys == null || keys.Length == 0)
            {
                functions.Add(BezierPiece(0, 0, 0, 0, 0));
            }
            else if (keys.Length == 1)
            {
                float v = keys[0].value * multiplier;
                functions.Add(BezierPiece(v, v, v, v, 0));
            }
            else
            {
                Keyframe first = keys[0];
                Keyframe last = keys[keys.Length - 1];
                for (int cycle = 0; cycle < cycles; cycle++)
                {
                    if (first.time > 0f && last.time > first.time)
                    {
                        float v = first.value * multiplier;
                        functions.Add(BezierPiece(v, v, v, v, (float)cycle / cycles));
                    }
                    for (int i = 0; i < keys.Length - 1; i++)
                    {
                        Keyframe k0 = keys[i];
                        Keyframe k1 = keys[i + 1];
                        float dt = k1.time - k0.time;
                        if (dt <= 0f) continue;

                        float p0 = k0.value * multiplier;
                        float p3 = k1.value * multiplier;
                        float outT = Finite(k0.outTangent);
                        float inT = Finite(k1.inTangent);
                        float p1 = (k0.value + outT * dt / 3f) * multiplier;
                        float p2 = (k1.value - inT * dt / 3f) * multiplier;
                        // Control points are in value space, so squeezing a cycle into 1/cycles
                        // of the time range only moves where each piece starts.
                        functions.Add(BezierPiece(p0, p1, p2, p3, (cycle + k0.time) / cycles));
                    }
                    if (last.time < 1f && last.time > first.time)
                    {
                        float v = last.value * multiplier;
                        functions.Add(BezierPiece(v, v, v, v, (cycle + last.time) / cycles));
                    }
                }
                if (functions.Items.Count == 0)
                {
                    float v = keys[0].value * multiplier;
                    functions.Add(BezierPiece(v, v, v, v, 0));
                }
            }

            return new JObject().Set("type", "PiecewiseBezier").Set("functions", functions);
        }

        private static JToken BezierPiece(float p0, float p1, float p2, float p3, float start)
        {
            var fn = new JObject().Set("p0", p0).Set("p1", p1).Set("p2", p2).Set("p3", p3);
            return new JObject().Set("function", fn).Set("start", start);
        }

        private static float Finite(float v) => (float.IsNaN(v) || float.IsInfinity(v)) ? 0f : v;

        // ---- colors ------------------------------------------------------------------------

        public static JToken Color(Color c) =>
            new JObject().Set("r", c.r).Set("g", c.g).Set("b", c.b).Set("a", c.a);

        public static JToken ConstantColor(Color c) =>
            new JObject().Set("type", "ConstantColor").Set("color", Color(c));

        /// <summary>Unity MinMaxGradient → a quarks color generator, every color multiplied by <paramref name="tint"/>.</summary>
        public static JToken StartColor(ParticleSystem.MinMaxGradient g, Color tint)
        {
            switch (g.mode)
            {
                case ParticleSystemGradientMode.Color:
                    return ConstantColor(g.color * tint);
                case ParticleSystemGradientMode.TwoColors:
                    return new JObject().Set("type", "RandomColor").Set("a", Color(g.colorMin * tint)).Set("b", Color(g.colorMax * tint));
                case ParticleSystemGradientMode.Gradient:
                    return Gradient(g.gradient, tint);
                case ParticleSystemGradientMode.TwoGradients:
                    return new JObject()
                        .Set("type", "RandomColorBetweenGradient")
                        .Set("gradient1", Gradient(g.gradientMin, tint))
                        .Set("gradient2", Gradient(g.gradientMax, tint));
                case ParticleSystemGradientMode.RandomColor:
                    return Gradient(g.gradient, tint);
                default:
                    return ConstantColor(g.color * tint);
            }
        }

        /// <summary>
        /// Like StartColor but always yields a quarks Gradient — used by Color-over-Lifetime,
        /// whose quarks behavior (ColorOverLife) takes a gradient. Constant/two-color Unity modes
        /// are widened into flat gradients.
        /// </summary>
        public static JToken StartColorGradient(ParticleSystem.MinMaxGradient g)
        {
            switch (g.mode)
            {
                case ParticleSystemGradientMode.Gradient:
                case ParticleSystemGradientMode.RandomColor:
                    return Gradient(g.gradient);
                case ParticleSystemGradientMode.TwoGradients:
                    return Gradient(g.gradientMax);
                case ParticleSystemGradientMode.TwoColors:
                    return GradientFromColors(g.colorMin, g.colorMax);
                default:
                    return GradientFromColors(g.color, g.color);
            }
        }

        /// <summary>
        /// Unity MinMaxGradient → a quarks color generator as <see cref="StartColor"/>, its gradients
        /// in the form the current format writes: color and alpha keys.
        /// </summary>
        public static JToken ColorKeys(ParticleSystem.MinMaxGradient g)
        {
            switch (g.mode)
            {
                case ParticleSystemGradientMode.Gradient:
                case ParticleSystemGradientMode.RandomColor:
                    return ColorKeys(g.gradient);
                case ParticleSystemGradientMode.TwoGradients:
                    return new JObject()
                        .Set("type", "RandomColorBetweenGradient")
                        .Set("gradient1", ColorKeys(g.gradientMin))
                        .Set("gradient2", ColorKeys(g.gradientMax));
                default:
                    return StartColor(g, UnityEngine.Color.white);
            }
        }

        private static JToken ColorKeys(Gradient g)
        {
            var times = new SortedSet<float> { 0f, 1f };
            AddKeyTimes(times, g);
            var color = new JArray();
            var alpha = new JArray();
            foreach (float t in times)
            {
                Color c = g != null ? g.Evaluate(t) : UnityEngine.Color.white;
                color.Add(new JObject().Set("value", new JObject().Set("x", c.r).Set("y", c.g).Set("z", c.b)).Set("pos", t));
                alpha.Add(new JObject().Set("value", c.a).Set("pos", t));
            }
            return new JObject()
                .Set("type", "Gradient")
                .Set("color", new JObject().Set("type", "CLinearFunction").Set("subType", "Vector3").Set("keys", color))
                .Set("alpha", new JObject().Set("type", "CLinearFunction").Set("subType", "Number").Set("keys", alpha));
        }

        private static JToken GradientFromColors(Color a, Color b)
        {
            var range = new JObject().Set("type", "ColorRange").Set("a", Color(a)).Set("b", Color(b));
            var functions = new JArray().Add(new JObject().Set("function", range).Set("start", 0));
            return new JObject().Set("type", "Gradient").Set("functions", functions);
        }

        /// <summary>
        /// Unity Gradient → the quarks Gradient "functions" (ColorRange pieces) form, which
        /// Gradient.fromJSON accepts. Color and alpha keys are unified by sampling Evaluate() at
        /// every key time (Evaluate returns interpolated RGBA), so both channels round-trip.
        /// </summary>
        public static JToken Gradient(Gradient g) => Gradient(g, UnityEngine.Color.white);

        /// <summary>Like <see cref="Gradient(UnityEngine.Gradient)"/>, every stop multiplied by <paramref name="tint"/>.</summary>
        public static JToken Gradient(Gradient g, Color tint)
        {
            var times = new SortedSet<float> { 0f, 1f };
            AddKeyTimes(times, g);
            return SampledGradient(times, t => (g != null ? g.Evaluate(t) : UnityEngine.Color.white) * tint);
        }

        /// <summary>Adds the color and alpha key times of <paramref name="g"/> (0..1) to <paramref name="times"/>.</summary>
        public static void AddKeyTimes(ISet<float> times, Gradient g)
        {
            if (g == null) return;
            foreach (var k in g.colorKeys) times.Add(Mathf.Clamp01(k.time));
            foreach (var k in g.alphaKeys) times.Add(Mathf.Clamp01(k.time));
        }

        /// <summary>
        /// A quarks Gradient through <paramref name="evaluate"/> sampled at <paramref name="times"/>
        /// (0..1), linear in between — exact wherever the source is piecewise linear on those times.
        /// </summary>
        public static JToken SampledGradient(IEnumerable<float> times, System.Func<float, Color> evaluate)
        {
            var timeList = new List<float>(times);
            var stops = new List<Color>();
            foreach (float t in timeList)
            {
                stops.Add(evaluate(t));
            }
            if (stops.Count == 1)
            {
                stops.Add(stops[0]);
                timeList.Add(1f);
            }

            var functions = new JArray();
            for (int i = 0; i < stops.Count - 1; i++)
            {
                var range = new JObject().Set("type", "ColorRange").Set("a", Color(stops[i])).Set("b", Color(stops[i + 1]));
                functions.Add(new JObject().Set("function", range).Set("start", timeList[i]));
            }
            return new JObject().Set("type", "Gradient").Set("functions", functions);
        }
    }
}
