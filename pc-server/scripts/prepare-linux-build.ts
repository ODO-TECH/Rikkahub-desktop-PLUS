import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";

// Bun 1.4.2 on Linux could not load these optional ssh2 N-API accelerators
// (uv_version_string). Keep their exclusion for the 1.4.5 upgrade: the isolated
// Debian check imported ssh2 successfully, but had no accelerator binaries to
// verify native loading. That checks the JavaScript fallback, not N-API support.
const optionalBindings = [
  resolve(import.meta.dir, "../node_modules/ssh2/lib/protocol/crypto/build/Release/sshcrypto.node"),
  resolve(import.meta.dir, "../node_modules/cpu-features/build/Release/cpufeatures.node"),
];

if (process.platform !== "linux") {
  console.log(`Keeping local optional SSH accelerators for ${process.platform}; the Linux Bun bundle externalizes them.`);
  process.exit(0);
}

// Linux/Docker 不内嵌 Windows bash 运行时，但 embedded-bash.ts 的静态 file import
// 仍要求该文件在构建时存在。干净 checkout 里 bash-bundle.tar.gz 是 gitignored 的，
// 这里放一个最小合法空 tar.gz 占位；运行期非 win32 不会读取它。
const bashBundlePath = resolve(import.meta.dir, "../assets/bash-bundle.tar.gz");
if (!existsSync(bashBundlePath)) {
  mkdirSync(resolve(import.meta.dir, "../assets"), { recursive: true });
  writeFileSync(bashBundlePath, gzipSync(Buffer.alloc(1024)));
  console.log(`Created placeholder bash bundle for Linux build: ${bashBundlePath}`);
}

for (const binding of optionalBindings) {
  if (!existsSync(binding)) continue;
  rmSync(binding);
  console.log(`Removed optional Linux-incompatible SSH accelerator: ${binding}`);
}
