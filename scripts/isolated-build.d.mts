export function allowedBuildPath(path: string): boolean;
export function copyBuildTree(source: string, target: string): Promise<number>;
export function rebaseBuildShim(text: string, source: string, target: string): string;
