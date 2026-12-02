// Native mandatory-label access avoids spawning icacls in every fresh preparer.
// LABEL_SECURITY_INFORMATION touches only the integrity label, not the DACL,
// owner or audit ACEs. Windows propagates OI/CI inheritance to existing children.
import { dlopen, toArrayBuffer } from "bun:ffi";

const LABEL_SECURITY_INFORMATION = 0x10;
const SE_FILE_OBJECT = 1;
const SDDL_REVISION_1 = 1;

function labelFfi() {
  return dlopen("advapi32.dll", {
    GetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    SetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "bool" },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: { args: ["ptr", "u32", "u32", "ptr", "ptr"], returns: "bool" },
    GetSecurityDescriptorSacl: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "bool" },
  });
}

function memoryFfi() {
  return dlopen("kernel32.dll", {
    LocalFree: { args: ["ptr"], returns: "ptr" },
    GetLastError: { args: [], returns: "u32" },
  });
}

/** Fail closed on an unreadable/unrecognized label. No cached label assertions. */
export function readWindowsIntegrityLabel(path: string): "low" | "medium" | "unknown" {
  const ffi = labelFfi();
  const memory = memoryFfi();
  const descriptor = new BigUint64Array(1), text = new BigUint64Array(1);
  try {
    const code = ffi.symbols.GetNamedSecurityInfoW(Buffer.from(path+"\0", "utf16le"), SE_FILE_OBJECT,
      LABEL_SECURITY_INFORMATION, null, null, null, null, descriptor);
    if (code !== 0 || !descriptor[0]) return "unknown";
    const length = new Uint32Array(1);
    if (!ffi.symbols.ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor[0], SDDL_REVISION_1,
      LABEL_SECURITY_INFORMATION, text, length) || !text[0] || !length[0] || length[0] > 65536) return "unknown";
    const sddl = Buffer.from(toArrayBuffer(text[0], 0, (length[0]-1)*2)).toString("utf16le");
    // Mandatory-label ACEs contain six SDDL fields. Ignore inherit-only entries
    // and require no-write-up, which is the protection used by this application.
    const labels = [...sddl.matchAll(/\(ML;([^;]*);([^;]*);;;([^;)]+)\)/g)]
      .filter(([, flags, rights]) => !flags!.includes("IO") && rights!.includes("NW"))
      .map(([, , , sid]) => sid);
    if (labels.length !== 1) return "unknown";
    if (labels[0] === "LW" || labels[0] === "S-1-16-4096") return "low";
    if (labels[0] === "ME" || labels[0] === "S-1-16-8192") return "medium";
    return "unknown";
  } finally {
    if (text[0]) memory.symbols.LocalFree(text[0]);
    if (descriptor[0]) memory.symbols.LocalFree(descriptor[0]);
    ffi.close(); memory.close();
  }
}

/** Same inheritable no-write-up label as icacls /setintegritylevel (OI)(CI)L/M.
 * SetNamedSecurityInfo propagates inheritable ACEs; LABEL_SECURITY_INFORMATION
 * leaves unrelated security information intact. No privilege elevation needed. */
export function setWindowsIntegrityLabel(path: string, level: "low" | "medium"): void {
  const ffi = labelFfi();
  const memory = memoryFfi();
  const descriptor = new BigUint64Array(1);
  try {
    const sddl = Buffer.from(`S:(ML;OICI;NW;;;${level === "low" ? "LW" : "ME"})\0`, "utf16le");
    if (!ffi.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, descriptor, null)) {
      throw new Error(`Create integrity label failed (${memory.symbols.GetLastError()})`);
    }
    const present = new Uint32Array(1), sacl = new BigUint64Array(1), defaulted = new Uint32Array(1);
    if (!ffi.symbols.GetSecurityDescriptorSacl(descriptor[0]!, present, sacl, defaulted) || !present[0] || !sacl[0]) {
      throw new Error(`Read integrity ACL failed (${memory.symbols.GetLastError()})`);
    }
    const code = ffi.symbols.SetNamedSecurityInfoW(Buffer.from(path+"\0", "utf16le"), SE_FILE_OBJECT,
      LABEL_SECURITY_INFORMATION, null, null, null, sacl[0]);
    if (code !== 0) throw new Error(`Set integrity label failed (${code})`);
  } finally {
    if (descriptor[0]) memory.symbols.LocalFree(descriptor[0]);
    ffi.close(); memory.close();
  }
}
