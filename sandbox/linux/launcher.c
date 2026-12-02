// RikkaHub's unprivileged Linux x86_64 launcher. No setuid, no external runtime.
// Landlock restricts content mutation, not every metadata operation or networking.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/prctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#if !defined(__x86_64__)
#error This release supports Linux x86_64 only
#endif
#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif

static void die(const char *message) {
    fprintf(stderr, "rikkahub sandbox: %s: %s\n", message, strerror(errno));
    exit(125);
}
static void reject(const char *message) {
    fprintf(stderr, "rikkahub sandbox: %s\n", message);
    exit(125);
}
static uint64_t parse_number(const char *value) {
    char *end;
    errno = 0;
    unsigned long long result = strtoull(value, &end, 10);
    if (errno || *value == '-' || !*value || *end) reject("invalid resource limit");
    return result;
}
static void path_join(char *out, const char *parent, const char *name) {
    if (snprintf(out, PATH_MAX, "%s/%s", parent, name) >= PATH_MAX) reject("path too long");
}
static int write_text(const char *path, const char *text) {
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    size_t size = strlen(text);
    ssize_t count = write(fd, text, size);
    int saved = errno;
    close(fd);
    errno = saved;
    return count == (ssize_t)size ? 0 : -1;
}
static void json_string(FILE *file, const char *text) {
    fputc('"', file);
    for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
        if (*p == '"' || *p == '\\') { fputc('\\', file); fputc(*p, file); }
        else if (*p < 32) fprintf(file, "\\u%04x", *p);
        else fputc(*p, file);
    }
    fputc('"', file);
}

struct resources {
    uint64_t memory;
    uint64_t pids;
    double cpus;
    int required;
    int active;
    char group[PATH_MAX];
    char detail[512];
};
static void remove_group(struct resources *resources) {
    if (!resources->group[0]) return;
    char file[PATH_MAX];
    path_join(file, resources->group, "cgroup.kill");
    (void)write_text(file, "1");
    // cgroup removal can race the last task's release; bounded retries, no recursion.
    for (int i = 0; i < 50; ++i) {
        if (rmdir(resources->group) == 0 || errno == ENOENT) return;
        if (errno != EBUSY && errno != ENOTEMPTY) break;
        usleep(10000);
    }
}
static int setup_group(struct resources *resources, const char *configured_parent) {
    if (!resources->pids && !resources->memory && !resources->cpus) {
        strcpy(resources->detail, "Resource limits explicitly disabled");
        return 0;
    }
    char parent[PATH_MAX] = "";
    if (configured_parent && *configured_parent) {
        if (!realpath(configured_parent, parent)) goto unavailable;
        if (strncmp(parent, "/sys/fs/cgroup/", 15) != 0) {
            errno = EINVAL;
            goto unavailable;
        }
    } else {
        FILE *file = fopen("/proc/self/cgroup", "re");
        if (!file) goto unavailable;
        char *line = NULL;
        size_t capacity = 0;
        while (getline(&line, &capacity, file) >= 0) {
            if (strncmp(line, "0::/", 4) != 0) continue;
            line[strcspn(line, "\r\n")] = 0;
            if (strstr(line + 3, "/../")) break;
            if (snprintf(parent, sizeof(parent), "/sys/fs/cgroup%s", line + 3) >= PATH_MAX) parent[0] = 0;
            break;
        }
        free(line);
        fclose(file);
        if (!parent[0]) { errno = ENOTSUP; goto unavailable; }
    }
    char name[64];
    snprintf(name, sizeof(name), "rikkahub-sandbox-%ld", (long)getpid());
    path_join(resources->group, parent, name);
    if (mkdir(resources->group, 0700) != 0) { resources->group[0] = 0; goto unavailable; }
    char file[PATH_MAX], value[64];
    if (resources->pids) {
        path_join(file, resources->group, "pids.max");
        snprintf(value, sizeof(value), "%llu", (unsigned long long)resources->pids);
        if (write_text(file, value)) goto unavailable;
    }
    if (resources->memory) {
        path_join(file, resources->group, "memory.max");
        snprintf(value, sizeof(value), "%llu", (unsigned long long)resources->memory);
        if (write_text(file, value)) goto unavailable;
    }
    if (resources->cpus) {
        path_join(file, resources->group, "cpu.max");
        snprintf(value, sizeof(value), "%.0f 100000", resources->cpus * 100000);
        if (write_text(file, value)) goto unavailable;
    }
    // Full tree cleanup requires cgroup.kill (Linux >=5.14), already implied by ABI 3.
    path_join(file, resources->group, "cgroup.kill");
    if (access(file, W_OK)) goto unavailable;
    resources->active = 1;
    strcpy(resources->detail, "Delegated cgroup v2; pids include threads; memory/CPU unlimited unless configured");
    return 0;
unavailable:
    snprintf(resources->detail, sizeof(resources->detail), "No usable cgroup delegation: %s", strerror(errno));
    remove_group(resources);
    resources->group[0] = 0;
    if (resources->required) return -1;
    fprintf(stderr, "rikkahub sandbox: %s; file sandbox remains active\n", resources->detail);
    return 0;
}

static uint64_t write_rights(void) {
    return LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR |
        LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |
        LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
        LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |
        LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM |
        LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_TRUNCATE;
}
static int writable_fd(const char *input) {
    char path[PATH_MAX];
    if (*input != '/' || !realpath(input, path)) die("writable directory must exist and be absolute");
    const char *protected[] = { "/", "/home", "/root", "/etc", "/usr", "/var", "/proc", "/sys", "/dev", "/run", "/boot", "/tmp", "/mnt", NULL };
    for (int i = 0; protected[i]; ++i) if (!strcmp(path, protected[i])) reject("writable directory is too broad");
    // Read local accounts directly: a static launcher must not load NSS modules.
    // The caller additionally validates the original user's home before redirecting HOME.
    FILE *accounts = fopen("/etc/passwd", "re");
    if (accounts) {
        char *line = NULL;
        size_t capacity = 0;
        int is_home = 0;
        while (getline(&line, &capacity, accounts) >= 0) {
            char *cursor = line, *fields[7];
            int field_count = 0;
            while (field_count < 7 && (fields[field_count] = strsep(&cursor, ":"))) ++field_count;
            if (field_count < 7) continue;
            char *end;
            unsigned long uid = strtoul(fields[2], &end, 10);
            if (*fields[2] && !*end && uid == (unsigned long)getuid() && !strcmp(path, fields[5])) { is_home = 1; break; }
        }
        free(line);
        fclose(accounts);
        if (is_home) reject("the user home root cannot be a writable exception");
    }
    if (!strncmp(path, "/mnt/", 5) && path[5] >= 'a' && path[5] <= 'z' && !path[6]) reject("a WSL drive root cannot be writable");
    int fd = open(path, O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) die("open writable directory");
    return fd;
}
static void install_landlock(int *directories, int count) {
    struct landlock_ruleset_attr attributes = { .handled_access_fs = write_rights() };
    int ruleset = syscall(SYS_landlock_create_ruleset, &attributes, sizeof(attributes), 0);
    if (ruleset < 0) die("create Landlock ruleset");
    for (int i = 0; i < count; ++i) {
        struct landlock_path_beneath_attr rule = {
            .allowed_access = write_rights() & ~(LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_BLOCK),
            .parent_fd = directories[i],
        };
        if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)) die("add Landlock directory");
        close(directories[i]);
    }
    // Development tools legitimately open sink/random/terminal devices for write.
    // Grant only WRITE_FILE there, never directory creation/removal or general /dev.
    const char *devices[] = { "/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/ptmx", "/dev/pts", NULL };
    for (int i = 0; devices[i]; ++i) {
        int fd = open(devices[i], O_PATH | O_CLOEXEC);
        if (fd < 0 && errno == ENOENT) continue;
        if (fd < 0) die("open permitted device");
        struct landlock_path_beneath_attr rule = { .allowed_access = LANDLOCK_ACCESS_FS_WRITE_FILE, .parent_fd = fd };
        if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)) die("allow terminal/sink device");
        close(fd);
    }
    if (syscall(SYS_landlock_restrict_self, ruleset, 0)) die("enforce Landlock");
    close(ruleset);
}

#define DENY(call) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##call, 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
static void install_seccomp(void) {
    struct sock_filter instructions[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x40000000U, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
        // clone3's pointed-to flags cannot be inspected. ENOSYS lets libc use clone.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone3, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 4),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x7e020000U, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        DENY(mount), DENY(umount2), DENY(pivot_root), DENY(chroot), DENY(setns), DENY(unshare),
        DENY(open_tree), DENY(move_mount), DENY(fsopen), DENY(fsconfig), DENY(fsmount), DENY(mount_setattr),
        DENY(ptrace), DENY(process_vm_writev), DENY(pidfd_getfd), DENY(kcmp),
        DENY(bpf), DENY(perf_event_open), DENY(userfaultfd), DENY(fanotify_init),
        DENY(io_uring_setup), DENY(io_uring_enter), DENY(io_uring_register),
        DENY(open_by_handle_at), DENY(mknod), DENY(mknodat),
        DENY(init_module), DENY(finit_module), DENY(delete_module),
        DENY(kexec_load), DENY(kexec_file_load), DENY(reboot),
        DENY(swapon), DENY(swapoff), DENY(settimeofday), DENY(clock_settime),
        DENY(add_key), DENY(request_key), DENY(keyctl), DENY(iopl), DENY(ioperm),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = { .len = sizeof(instructions) / sizeof(instructions[0]), .filter = instructions };
    if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program)) die("enforce seccomp");
}

static volatile sig_atomic_t child_pid = -1;
static volatile sig_atomic_t stop_signal = 0;
static void forward_signal(int signal_number) {
    stop_signal = signal_number;
    if (child_pid > 0) kill(-(pid_t)child_pid, signal_number);
}
static uint64_t monotonic_ms(void) {
    struct timespec time;
    if (clock_gettime(CLOCK_MONOTONIC, &time)) die("read lifecycle clock");
    return (uint64_t)time.tv_sec * 1000 + (uint64_t)time.tv_nsec / 1000000;
}
static void reap_adopted_children(void) {
    // Become the subreaper so detached Bash/MCP sessions cannot evade cleanup
    // merely by leaving the backend's process group. Inspect only our children.
    char path[128];
    snprintf(path, sizeof(path), "/proc/self/task/%ld/children", (long)getpid());
    for (int attempt = 0; attempt < 100; ++attempt) {
        FILE *file = fopen(path, "re");
        if (!file) return;
        long pid;
        int children = 0;
        while (fscanf(file, "%ld", &pid) == 1) {
            if (pid > 0) { (void)kill((pid_t)pid, SIGKILL); ++children; }
        }
        fclose(file);
        while (waitpid(-1, NULL, WNOHANG) > 0) {}
        if (!children) return;
        usleep(10000);
    }
}
static void close_unrelated_fds(void) {
    if (syscall(SYS_close_range, 3U, ~0U, 0) == 0) return;
    long maximum = sysconf(_SC_OPEN_MAX);
    if (maximum < 0 || maximum > 1048576) maximum = 1048576;
    for (int fd = 3; fd < maximum; ++fd) close(fd);
}
static void publish_report(int abi, const struct resources *resources) {
    int fd = memfd_create("rikkahub-sandbox-report", MFD_ALLOW_SEALING);
    if (fd < 0) die("create sandbox report");
    FILE *file = fdopen(dup(fd), "w");
    if (!file) die("open sandbox report");
    fprintf(file, "{\"version\":1,\"pid\":%ld,\"landlockAbi\":%d,\"seccomp\":true,\"noNewPrivileges\":true,\"outsideCreateDenied\":true,\"outsideTruncateDenied\":true,\"insideWritable\":true,\"resources\":{\"state\":", (long)getpid(), abi);
    json_string(file, resources->active ? "enforced" : (!resources->pids && !resources->memory && !resources->cpus ? "unlimited" : "unavailable"));
    fprintf(file, ",\"memoryBytes\":%llu,\"processLimit\":%llu,\"cpus\":%.6f,\"detail\":", (unsigned long long)(resources->active ? resources->memory : 0), (unsigned long long)(resources->active ? resources->pids : 0), resources->active ? resources->cpus : 0);
    json_string(file, resources->detail);
    fputs("}}\n", file);
    if (fclose(file)) die("write sandbox report");
    if (fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_SEAL)) die("seal sandbox report");
    if (lseek(fd, 0, SEEK_SET) < 0) die("rewind sandbox report");
    char value[32];
    snprintf(value, sizeof(value), "%d", fd);
    if (setenv("RIKKAHUB_SANDBOX_REPORT_FD", value, 1) || setenv("RIKKAHUB_SANDBOX", "restricted", 1)) die("set sandbox environment");
}

int main(int argc, char **argv) {
    int abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (argc == 2 && !strcmp(argv[1], "--probe")) {
        printf("{\"landlockAbi\":%d,\"minimumAbi\":3,\"uid\":%ld}\n", abi, (long)getuid());
        return abi >= 3 ? 0 : 125;
    }
    if (abi < 3) reject("Landlock ABI >=3 is required (enabled Linux >=6.2); refusing unrestricted fallback");
    if (getuid() == 0 || geteuid() == 0 || getuid() != geteuid() || getgid() != getegid()) reject("run as an ordinary user; root/setuid launch is unsupported");
    const pid_t parent = getppid();
    struct sigaction action = { .sa_handler = forward_signal };
    sigemptyset(&action.sa_mask);
    sigaction(SIGTERM, &action, NULL);
    sigaction(SIGINT, &action, NULL);
    sigaction(SIGHUP, &action, NULL);
    if (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) || prctl(PR_SET_PDEATHSIG, SIGTERM, 0, 0, 0)) die("watch launcher parent");
    if (getppid() != parent) reject("launcher parent exited during startup");
    const char *writable[1024];
    int count = 0, command = 0;
    struct resources resources = { .pids = 8192 };
    const char *group_parent = NULL;
    for (int i = 1; i < argc; ++i) {
        if (!strcmp(argv[i], "--")) { command = i + 1; break; }
        if (!strcmp(argv[i], "--require-resources")) { resources.required = 1; continue; }
        if (i + 1 >= argc) reject("missing launcher option value");
        const char *option = argv[i], *value = argv[++i];
        if (!strcmp(option, "--writable")) {
            if (count >= 1024) reject("too many writable directories");
            writable[count++] = value;
        } else if (!strcmp(option, "--memory-bytes")) resources.memory = parse_number(value);
        else if (!strcmp(option, "--pids")) resources.pids = parse_number(value);
        else if (!strcmp(option, "--cgroup-parent")) group_parent = value;
        else if (!strcmp(option, "--cpus")) {
            char *end;
            resources.cpus = strtod(value, &end);
            if (!*value || *end || !(resources.cpus >= 0 && resources.cpus <= 1000000) || (resources.cpus > 0 && resources.cpus < 0.01)) reject("invalid CPU limit (0 or >=0.01)");
        } else reject("unknown launcher option");
    }
    if (!count || !command || command >= argc || argv[command][0] != '/') reject("usage: rikkahub-sandbox --writable DIR [options] -- /absolute/program [args]");
    if (setup_group(&resources, group_parent)) reject(resources.detail);
    // Real files owned by this uid distinguish Landlock denial from ordinary DAC.
    char canary[] = "/tmp/rikkahub-sandbox-check-XXXXXX";
    if (!mkdtemp(canary)) die("create sandbox check directory");
    char existing[PATH_MAX], outside[PATH_MAX];
    path_join(existing, canary, "existing");
    path_join(outside, canary, "new");
    int fd = open(existing, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0 || write(fd, "canary", 6) != 6) die("create sandbox check file");
    close(fd);
    fflush(NULL);
    const pid_t launcher_pid = getpid();
    pid_t child = fork();
    if (child < 0) die("fork sandbox child");
    if (child == 0) {
        // If this native monitor itself is killed, at least the backend cannot
        // remain running. Its normal parent-death path also reaps descendants.
        if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) || getppid() != launcher_pid || stop_signal) _exit(125);
        setpgid(0, 0);
        if (resources.active) {
            char file[PATH_MAX], value[32];
            path_join(file, resources.group, "cgroup.procs");
            snprintf(value, sizeof(value), "%ld", (long)getpid());
            if (write_text(file, value)) die("join sandbox cgroup");
        }
        close_unrelated_fds();
        int directories[1024];
        for (int i = 0; i < count; ++i) directories[i] = writable_fd(writable[i]);
        struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
        struct __user_cap_data_struct caps[2] = {{0}, {0}};
        if (syscall(SYS_capset, &header, caps) || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) die("drop privileges");
        install_landlock(directories, count);
        install_seccomp();
        fd = open(existing, O_WRONLY | O_TRUNC | O_CLOEXEC);
        if (fd >= 0 || errno != EACCES) reject("outside truncate check failed");
        fd = open(outside, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
        if (fd >= 0 || errno != EACCES) reject("outside creation check failed");
        char inside[PATH_MAX];
        path_join(inside, writable[0], ".rikkahub-sandbox-check-XXXXXX");
        fd = mkstemp(inside);
        if (fd < 0) {
            fprintf(stderr, "rikkahub sandbox: granted data directory is not writable after enforcement: %s (%s). Check ownership and filesystem Landlock support; on WSL use the Linux filesystem instead of /mnt/c or /mnt/d.\n", writable[0], strerror(errno));
            exit(125);
        }
        close(fd);
        if (unlink(inside)) die("data directory cleanup check failed");
        publish_report(abi, &resources);
        execv(argv[command], argv + command);
        die("exec sandbox backend");
    }
    child_pid = child;
    setpgid(child, child);
    int status;
    uint64_t stopping_at = 0;
    for (;;) {
        pid_t waited = waitpid(child, &status, WNOHANG);
        if (waited == child) break;
        if (waited < 0 && errno != EINTR) die("wait for sandbox backend");
        if (stop_signal) {
            if (!stopping_at) { stopping_at = monotonic_ms(); kill(-child, stop_signal); }
            if (monotonic_ms() - stopping_at >= 5000) kill(-child, SIGKILL);
        }
        usleep(20000);
    }
    child_pid = -1;
    kill(-child, SIGKILL);
    reap_adopted_children();
    remove_group(&resources);
    unlink(existing);
    unlink(outside);
    rmdir(canary);
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
