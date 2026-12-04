// WebGPU usage flags as plain numbers (values fixed by the WebGPU spec), so the
// library neither needs the GPU* namespace globals at import time nor their
// TypeScript declarations, which lib.dom does not ship yet.

export const BUFFER_MAP_READ = 0x0001;
export const BUFFER_COPY_SRC = 0x0004;
export const BUFFER_COPY_DST = 0x0008;
export const BUFFER_UNIFORM = 0x0040;
export const BUFFER_STORAGE = 0x0080;

export const TEXTURE_COPY_SRC = 0x01;
export const TEXTURE_COPY_DST = 0x02;
export const TEXTURE_BINDING = 0x04;
export const TEXTURE_RENDER_ATTACHMENT = 0x10;

export const MAP_MODE_READ = 0x0001;
