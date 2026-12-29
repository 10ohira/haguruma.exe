// stealth.ts — Emulator environment spoofing framework for Frida
// This script is loaded BEFORE the game agent when running in emulator mode.
// It hooks system-level APIs to mask emulator fingerprints.
//
// !! IMPORTANT !!
// The actual bypass values (what to spoof, what to filter) must be filled in
// by someone who has analyzed the target anti-cheat's detection vectors.
// Sections marked TODO are intentionally left blank for that purpose.

"cut";

// ============================================================================
// CONFIG — Fill these in with real device values from a physical ARM phone
// ============================================================================

const STEALTH_CONFIG = {
    // TODO: Add property key→value pairs that the anti-cheat checks.
    // Example structure (fill with values from a real ARM device):
    // "ro.hardware": "qcom",
    // "ro.product.board": "sdm845",
    // "ro.boot.hardware": "qcom",
    // "ro.product.cpu.abi": "arm64-v8a",
    // "ro.product.cpu.abilist": "arm64-v8a,armeabi-v7a,armeabi",
    // "ro.boot.qemu": null,  // null = pretend property doesn't exist
    // "init.svc.qemu-props": null,
    // "ro.kernel.qemu": null,
    spoofProperties: {} as Record<string, string | null>,

    // TODO: Add Build field overrides (must match a real device)
    // "BOARD": "sdm845",
    // "HARDWARE": "qcom",
    // "MANUFACTURER": "samsung",
    // "MODEL": "SM-N960N",
    // "PRODUCT": "crownltexx",
    // "BRAND": "samsung",
    // "FINGERPRINT": "samsung/crownltexx/crownlte:...",
    spoofBuild: {} as Record<string, string>,

    // TODO: Fake /proc/cpuinfo content (copy from a real ARM device)
    fakeCpuinfo: "",

    // Substrings to filter from /proc/self/maps
    // These hide Frida and emulator traces from memory map scans
    mapsFilter: [
        "frida",
        "gadget",
        "linjector",
        // TODO: Add emulator-specific entries your anti-cheat scans for:
        // "libhoudini",
        // "ndk_translation",
        // "libnb",
    ] as string[],

    // Substrings to block from file access (fopen/open)
    // Returns ENOENT for files matching these patterns
    blockedPaths: [
        // TODO: Add emulator-specific device/file paths:
        // "/dev/qemu_pipe",
        // "/dev/goldfish_pipe",
        // "/sys/module/vboxguest",
        // "bluestacks",
    ] as string[],
};

// ============================================================================
// 1. Java layer — android.os.Build field spoofing
// ============================================================================

const spoofBuildFields = () => {
    const entries = Object.entries(STEALTH_CONFIG.spoofBuild);
    if (entries.length === 0) return;

    Java.perform(() => {
        const Build = Java.use("android.os.Build");
        for (const [field, value] of entries) {
            try {
                const f = Build.class.getDeclaredField(field);
                f.setAccessible(true);
                f.set(null, Java.use("java.lang.String").$new(value));
            } catch (e) {
                // Field may not exist on this API level — skip silently
            }
        }
    });
};

// ============================================================================
// 2. Native layer — __system_property_get hook
// ============================================================================

const hookSystemPropertyGet = () => {
    const entries = Object.entries(STEALTH_CONFIG.spoofProperties);
    if (entries.length === 0) return;

    const propGet = Module.findExportByName("libc.so", "__system_property_get");
    if (!propGet) return;

    Interceptor.attach(propGet, {
        onEnter(args) {
            this.name = args[0].readCString();
            this.valueBuf = args[1];
        },
        onLeave(retval) {
            const name: string = this.name;
            if (name in STEALTH_CONFIG.spoofProperties) {
                const fake = STEALTH_CONFIG.spoofProperties[name];
                if (fake === null) {
                    // Pretend property doesn't exist
                    this.valueBuf.writeUtf8String("");
                    retval.replace(ptr(0));
                } else {
                    this.valueBuf.writeUtf8String(fake);
                }
            }
        }
    });
};

// ============================================================================
// 3. File access hooks — /proc/cpuinfo, /proc/self/maps, blocked paths
// ============================================================================

const hookFileAccess = () => {
    const fopen = Module.findExportByName("libc.so", "fopen");
    if (!fopen) return;

    // Track which FILE* pointers came from spoofed paths
    const spoofedHandles = new Map<string, string>();

    Interceptor.attach(fopen, {
        onEnter(args) {
            this.path = args[0].readCString();
        },
        onLeave(retval) {
            const path: string = this.path;
            if (!path) return;

            // Block emulator-specific files
            for (const blocked of STEALTH_CONFIG.blockedPaths) {
                if (path.includes(blocked)) {
                    // Return NULL (file not found)
                    retval.replace(ptr(0));
                    return;
                }
            }

            // Track cpuinfo and maps opens for content spoofing
            if (path === "/proc/cpuinfo" && STEALTH_CONFIG.fakeCpuinfo) {
                spoofedHandles.set(retval.toString(), "cpuinfo");
            }
            if (path === "/proc/self/maps") {
                spoofedHandles.set(retval.toString(), "maps");
            }
        }
    });

    // Hook fgets to filter maps content line by line
    const fgets = Module.findExportByName("libc.so", "fgets");
    if (!fgets) return;

    Interceptor.attach(fgets, {
        onEnter(args) {
            this.buf = args[0];
            this.stream = args[2];
        },
        onLeave(retval) {
            if (retval.isNull()) return;
            const key = this.stream.toString();
            const type = spoofedHandles.get(key);
            if (!type) return;

            if (type === "maps") {
                const line = this.buf.readCString();
                if (!line) return;
                const lower = line.toLowerCase();
                for (const filter of STEALTH_CONFIG.mapsFilter) {
                    if (lower.includes(filter)) {
                        // Skip this line — call fgets again to get the next one
                        // Write an empty line so the caller doesn't see the filtered entry
                        this.buf.writeUtf8String("");
                        retval.replace(ptr(0));
                        return;
                    }
                }
            }
        }
    });
};

// ============================================================================
// 4. /proc/self/status — TracerPid spoofing (hide debugger/Frida attach)
// ============================================================================

const hookTracerPid = () => {
    const fopen = Module.findExportByName("libc.so", "fopen");
    if (!fopen) return;

    const statusHandles = new Set<string>();

    Interceptor.attach(fopen, {
        onEnter(args) {
            this.path = args[0].readCString();
        },
        onLeave(retval) {
            if (this.path === "/proc/self/status" && !retval.isNull()) {
                statusHandles.add(retval.toString());
            }
        }
    });

    const fgets = Module.findExportByName("libc.so", "fgets");
    if (!fgets) return;

    Interceptor.attach(fgets, {
        onEnter(args) {
            this.buf = args[0];
            this.stream = args[2];
        },
        onLeave(retval) {
            if (retval.isNull()) return;
            if (!statusHandles.has(this.stream.toString())) return;

            const line = this.buf.readCString();
            if (line && line.startsWith("TracerPid:")) {
                this.buf.writeUtf8String("TracerPid:\t0\n");
            }
        }
    });
};

// ============================================================================
// 5. Frida detection countermeasures
// ============================================================================

const hookFridaDetection = () => {
    // Hook pthread_create to rename Frida threads
    // TODO: XIGNCODE3 scans thread names for "gmain", "gdbus", "frida" etc.
    // This requires hooking pthread_setname_np or intercepting /proc/self/task reads.
    // Implementation depends on the specific detection vectors used.

    // Hook strstr to prevent Frida string scanning in memory
    const strstr = Module.findExportByName("libc.so", "strstr");
    if (!strstr) return;

    const fridaStrings = ["frida", "gadget", "linjector", "gmain", "gdbus"];

    Interceptor.attach(strstr, {
        onEnter(args) {
            this.haystack = args[0];
            this.needle = args[1];
        },
        onLeave(retval) {
            if (retval.isNull()) return;
            try {
                const needle = this.needle.readCString();
                if (needle && fridaStrings.some(s => needle.toLowerCase().includes(s))) {
                    retval.replace(ptr(0));
                }
            } catch (_) {}
        }
    });
};

// ============================================================================
// 6. ENTRYPOINT — called from index.ts before the game agent loads
// ============================================================================

const initStealth = () => {
    send(["stealth", "Initializing stealth mode..."]);

    try {
        hookSystemPropertyGet();
        send(["stealth", "Property hooks installed"]);
    } catch (e) {
        send(["stealth-error", `Property hooks failed: ${e}`]);
    }

    try {
        hookFileAccess();
        send(["stealth", "File access hooks installed"]);
    } catch (e) {
        send(["stealth-error", `File access hooks failed: ${e}`]);
    }

    try {
        hookTracerPid();
        send(["stealth", "TracerPid hook installed"]);
    } catch (e) {
        send(["stealth-error", `TracerPid hook failed: ${e}`]);
    }

    try {
        hookFridaDetection();
        send(["stealth", "Frida detection hooks installed"]);
    } catch (e) {
        send(["stealth-error", `Frida detection hooks failed: ${e}`]);
    }

    try {
        spoofBuildFields();
        send(["stealth", "Build fields spoofed"]);
    } catch (e) {
        send(["stealth-error", `Build field spoof failed: ${e}`]);
    }

    send(["stealth", "Stealth mode ready"]);
};

// Auto-init when this script is loaded
initStealth();
