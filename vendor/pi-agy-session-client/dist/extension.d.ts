import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { type Launch } from './adapter.js';
type Setup = Pick<Launch, 'binary' | 'permissions'>;
export default function extension(pi: ExtensionAPI, setup?: (cwd: string) => Setup | Promise<Setup>): void;
export {};
