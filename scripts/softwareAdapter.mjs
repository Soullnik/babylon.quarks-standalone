/**
 * The arguments that have Chromium leave the GPU alone and draw on SwiftShader, as in CI. On Linux it
 * also needs Vulkan on SwiftShader: without it nothing there can back the canvas of a WebGPU engine,
 * and the first frame loses the device.
 */
export const SOFTWARE_ADAPTER = [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    ...(process.platform === 'linux' ? ['--enable-features=Vulkan', '--use-vulkan=swiftshader'] : []),
];
