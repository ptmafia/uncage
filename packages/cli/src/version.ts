import { PROTOCOL, type ProtocolVersion } from '@uncage/protocol';
import pkg from '../package.json' with { type: 'json' };

/** This CLI's version (`@uncage/cli` package.json). */
export const CLI_VERSION: string = pkg.version;

const v = (p: ProtocolVersion): string => `${p[0]}.${p[1]}`;

/** `@uncage/cli <version> (protocol <min>–<max>)`: the first x.y.z on the line is the CLI's (installers read it). */
export const versionLine = (): string => `@uncage/cli ${CLI_VERSION} (protocol ${v(PROTOCOL.min)}–${v(PROTOCOL.max)})`;
