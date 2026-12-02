import { build } from 'tsup';

/** Tests run from src/, but agents start the built stdio bridge (`bridgePath` → `../dist/`): build it first. */
export default async function setup(): Promise<void> {
  await build({
    config: false,
    entry: { 'mcp-stdio-bridge': 'src/mcp-stdio-bridge.ts' },
    format: ['esm'],
    outDir: 'dist',
    clean: false,
    dts: false,
    silent: true,
    target: 'node22',
  });
}
