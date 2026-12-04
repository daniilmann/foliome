#include <sys/types.h>
#include <sys/ioctl.h>
#include <sys/proc_info.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <net/if.h>

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <libproc.h>
#include <stdbool.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sysexits.h>
#include <unistd.h>

/* Minimal user ABI of the PF operations in Apple XNU xnu-11417.140.69.
 * Shipping SDKs do not expose these definitions.
 * https://github.com/apple-oss-distributions/xnu/blob/xnu-11417.140.69/bsd/net/pfvar.h
 */
struct pfioc_iface {
    char pfiio_name[IFNAMSIZ];
    void *pfiio_buffer __attribute__((aligned(8)));
    int pfiio_esize __attribute__((aligned(8)));
    int pfiio_size;
    int pfiio_nzero;
    int pfiio_flags;
};

struct pfioc_remove_token {
    uint64_t token_value;
    uint64_t refcount;
};

struct __attribute__((packed)) pfioc_token {
    uint64_t token_value;
    uint64_t timestamp;
    pid_t pid;
    char name[64];
};

struct pfioc_tokens {
    int length;
    struct pfioc_token *tokens;
};

struct pf_interface_status {
    char name[IFNAMSIZ];
    uint64_t packets[2][2][2];
    uint64_t bytes[2][2][2];
    uint64_t reset_at;
    int flags, states, rules;
};

_Static_assert(sizeof(struct pfioc_token) == 84, "PF reference ABI");
_Static_assert(sizeof(struct pfioc_tokens) == 16, "PF reference query ABI");
_Static_assert(sizeof(struct pf_interface_status) == 168, "PF interface status ABI");

#define DIOCGETSTARTERS _IOWR('D', 5, struct pfioc_tokens)
#define DIOCIGETIFACES _IOWR('D', 87, struct pfioc_iface)

#define DIOCSTARTREF _IOR('D', 8, uint64_t)
#define DIOCSTOPREF _IOWR('D', 9, struct pfioc_remove_token)
#define DIOCSETIFFLAG _IOWR('D', 89, struct pfioc_iface)
#define DIOCCLRIFFLAG _IOWR('D', 90, struct pfioc_iface)
#define PFI_IFLAG_SKIP 0x0100

#if !defined(__APPLE__) || (!defined(__arm64__) && !defined(FOLIOME_PF_SMOKE_ONLY))
#error "Darwin arm64 is required"
#endif

_Static_assert(sizeof(void *) == 8, "Darwin LP64 ABI");
_Static_assert(IOCPARM_LEN(DIOCSTARTREF) == sizeof(uint64_t), "STARTREF ABI");
_Static_assert(IOCPARM_LEN(DIOCSTOPREF) == 16, "STOPREF ABI");
_Static_assert(sizeof(struct pfioc_iface) == 40, "PF interface ABI");
_Static_assert(offsetof(struct pfioc_iface, pfiio_name) == 0, "interface name ABI");
_Static_assert(offsetof(struct pfioc_iface, pfiio_flags) == 36, "interface flags ABI");
_Static_assert(IOCPARM_LEN(DIOCSETIFFLAG) == sizeof(struct pfioc_iface), "SETIFFLAG ABI");
_Static_assert(IOCPARM_LEN(DIOCCLRIFFLAG) == sizeof(struct pfioc_iface), "CLRIFFLAG ABI");

enum { operation_length = 15, token_length = 16, witness_fd = 3 };
_Static_assert(sizeof(((struct proc_bsdinfo *)0)->pbi_comm) > operation_length,
    "process command field must hold the full operation name");

static int
hex_value(char digit)
{
    if (digit >= '0' && digit <= '9')
        return digit - '0';
    if (digit >= 'a' && digit <= 'f')
        return digit - 'a' + 10;
    return -1;
}

static bool
read_frame(char *buffer, size_t length)
{
    size_t received = 0;
    while (received < length) {
        ssize_t count = read(STDIN_FILENO, buffer + received, length - received);
        if (count < 0 && errno == EINTR)
            continue;
        if (count <= 0)
            return false;
        received += (size_t)count;
    }

    char extra;
    ssize_t count;
    do {
        count = read(STDIN_FILENO, &extra, 1);
    } while (count < 0 && errno == EINTR);
    return count == 0;
}

static bool
read_token(uint64_t *token)
{
    char frame[token_length + 1];
    if (!read_frame(frame, sizeof(frame)) || frame[token_length] != '\n')
        return false;

    uint64_t value = 0;
    for (size_t index = 0; index < token_length; index++) {
        int digit = hex_value(frame[index]);
        if (digit < 0)
            return false;
        value = (value << 4) | (uint64_t)digit;
    }
    *token = value;
    return true;
}

#if !defined(FOLIOME_PF_SMOKE_ONLY)
static bool
private_input(void)
{
    struct stat status;
    if (fstat(STDIN_FILENO, &status) != 0)
        return false;
    if (S_ISFIFO(status.st_mode))
        return true;
    struct sockaddr address = {0};
    socklen_t length = sizeof(address);
    return S_ISSOCK(status.st_mode) &&
        getsockname(STDIN_FILENO, &address, &length) == 0 &&
        address.sa_family == AF_UNIX;
}

static bool
empty_witness(void)
{
    struct stat status;
    int flags = fcntl(witness_fd, F_GETFL);
    struct flock lock = { .l_type = F_WRLCK, .l_whence = SEEK_SET };
    return fcntl(witness_fd, F_SETLK, &lock) == 0 && flags >= 0 && (flags & O_ACCMODE) != O_RDONLY &&
        (flags & O_APPEND) == 0 && fstat(witness_fd, &status) == 0 &&
        S_ISREG(status.st_mode) && status.st_uid == 0 &&
        (status.st_mode & 07777) == 0600 &&
        status.st_nlink == 1 && status.st_size == 0;
}

static bool
write_witness(uint64_t token)
{
    char frame[token_length + 2];
    if (snprintf(frame, sizeof(frame), "%016" PRIx64 "\n", token) != token_length + 1)
        return false;

    size_t written = 0;
    while (written < token_length + 1) {
        ssize_t count = pwrite(witness_fd, frame + written,
            token_length + 1 - written, (off_t)written);
        if (count < 0 && errno == EINTR)
            continue;
        if (count <= 0)
            return false;
        written += (size_t)count;
    }
    return fsync(witness_fd) == 0 && fcntl(witness_fd, F_FULLFSYNC) == 0;
}

static bool
operation_name(const char *text)
{
    if (strlen(text) != operation_length || text[0] != 'f')
        return false;
    for (size_t index = 1; index < operation_length; index++) {
        if (hex_value(text[index]) < 0)
            return false;
    }
    return true;
}

static bool
positive_number(const char *text, uint64_t *value)
{
    if (*text < '1' || *text > '9')
        return false;
    for (const char *digit = text; *digit; digit++) {
        if (*digit < '0' || *digit > '9')
            return false;
    }
    errno = 0;
    uintmax_t parsed = strtoumax(text, NULL, 10);
    if (errno != 0 || parsed > UINT64_MAX)
        return false;
    *value = (uint64_t)parsed;
    return true;
}

static int
find_reference(int fd, const char *name, pid_t pid, uint64_t since)
{
    enum { max_references = 4096 };
    struct pfioc_token *items = calloc(max_references, sizeof(*items));
    if (items == NULL)
        return EX_OSERR;
    int limit = (int)(max_references * sizeof(*items));
    struct pfioc_tokens query = { .length = limit, .tokens = items };
    if (ioctl(fd, DIOCGETSTARTERS, &query) != 0) {
        int failure = errno == ENOENT ? EX_NOINPUT : EX_OSERR;
        free(items);
        return failure;
    }
    if (query.length < 0 || query.length >= limit ||
        (size_t)query.length % sizeof(*items) != 0) {
        free(items);
        return EX_PROTOCOL;
    }
    uint64_t token = 0;
    size_t matches = 0;
    for (size_t index = 0; index < (size_t)query.length / sizeof(*items); index++) {
        const struct pfioc_token *row = &items[index];
        if (row->pid != pid || memcmp(row->name, name, operation_length + 1) != 0)
            continue;
        if (row->timestamp < since) {
            free(items);
            return EX_PROTOCOL;
        }
        matches++;
        token = row->token_value;
    }
    free(items);
    if (matches == 0)
        return EX_NOINPUT;
    if (matches != 1 || token == 0)
        return EX_PROTOCOL;
    return write_witness(token) ? EX_OK : EX_IOERR;
}

static int
loopback_status(int fd)
{
    struct pf_interface_status status[2] = {0};
    struct pfioc_iface request = {0};
    memcpy(request.pfiio_name, "lo0", sizeof("lo0"));
    request.pfiio_buffer = status;
    request.pfiio_esize = (int)sizeof(status[0]);
    request.pfiio_size = 2;
    if (ioctl(fd, DIOCIGETIFACES, &request) != 0)
        return EX_OSERR;
    if (request.pfiio_size != 1 || memcmp(status[0].name, "lo0", sizeof("lo0")) != 0)
        return EX_PROTOCOL;
    return puts((status[0].flags & PFI_IFLAG_SKIP) ? "skip" : "filter") >= 0 &&
        fflush(stdout) == 0 ? EX_OK : EX_IOERR;
}

static bool
publish_identity(const char *operation)
{
    if (!operation_name(operation))
        return false;

    pid_t pid = getpid();
    struct proc_bsdinfo info = {0};
    char name[64] = {0};
    char boot[37] = {0};
    size_t boot_length = sizeof(boot);
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info) ||
        proc_name(pid, name, sizeof(name) - 1) <= 0 ||
        strcmp(operation, name) != 0 ||
        memcmp(operation, info.pbi_comm, operation_length + 1) != 0 ||
        sysctlbyname("kern.bootsessionuuid", boot, &boot_length, NULL, 0) != 0 ||
        boot_length != sizeof(boot) || boot[36] != '\0') {
        return false;
    }
    for (size_t index = 0; index < 36; index++) {
        char digit = boot[index];
        if (index == 8 || index == 13 || index == 18 || index == 23) {
            if (digit != '-')
                return false;
        } else if (hex_value(digit) < 0 && !(digit >= 'A' && digit <= 'F')) {
            return false;
        }
    }
    return printf("%s %jd %ju %ju %s\n", operation, (intmax_t)pid,
        (uintmax_t)info.pbi_start_tvsec, (uintmax_t)info.pbi_start_tvusec,
        boot) > 0 && fflush(stdout) == 0;
}

static int
process_gone(pid_t pid, uint64_t start_sec, uint64_t start_usec)
{
    struct proc_bsdinfo info = {0};
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) == sizeof(info)) {
        if (info.pbi_start_tvsec != start_sec || info.pbi_start_tvusec != start_usec)
            return EX_OK;
        return EX_TEMPFAIL;
    }
    return kill(pid, 0) < 0 && errno == ESRCH ? EX_OK : EX_TEMPFAIL;
}

static bool
pid_has_inet_sockets(pid_t pid, uint64_t expected_uid, struct proc_fdinfo *entries, int capacity)
{
    struct proc_bsdinfo info = {0};
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info))
        return kill(pid, 0) == 0 || errno != ESRCH;
    if (info.pbi_uid != expected_uid)
        return false;
    int length = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, entries, capacity);
    if (length < 0 || length >= capacity || length % sizeof(*entries) != 0)
        return true;
    if (length == 0)
        return kill(pid, 0) == 0 || errno != ESRCH;
    for (int index = 0; index < length / (int)sizeof(*entries); index++) {
        if (entries[index].proc_fdtype != PROX_FDTYPE_SOCKET)
            continue;
        struct socket_fdinfo sock = {0};
        if (proc_pidfdinfo(pid, entries[index].proc_fd, PROC_PIDFDSOCKETINFO, &sock,
            sizeof(sock)) != sizeof(sock))
            return true;
        if (sock.psi.soi_family == AF_INET || sock.psi.soi_family == AF_INET6)
            return true;
    }
    return false;
}

static int
executor_idle(uint64_t uid)
{
    const int max_pids = 8192, max_fds = 8192;
    pid_t *pids = calloc(max_pids, sizeof(*pids));
    struct proc_fdinfo *entries = calloc(max_fds, sizeof(*entries));
    if (pids == NULL || entries == NULL) {
        free(pids);
        free(entries);
        return EX_OSERR;
    }
    int pid_limit = (int)(max_pids * sizeof(*pids));
    int length = proc_listpids(PROC_UID_ONLY, (uint32_t)uid, pids, pid_limit);
    int result = EX_OK;
    if (length < 0 || length >= pid_limit || length % sizeof(*pids) != 0) {
        result = EX_TEMPFAIL;
    } else {
        for (int index = 0; index < length / (int)sizeof(*pids); index++) {
            if (pids[index] > 0 && pid_has_inet_sockets(pids[index], uid, entries,
                (int)(max_fds * sizeof(*entries)))) {
                result = EX_TEMPFAIL;
                break;
            }
        }
    }
    free(pids);
    free(entries);
    return result;
}

static int
open_pf(void)
{
    int fd = open("/dev/pf", O_RDWR | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0)
        return -1;
    struct stat status;
    if (fstat(fd, &status) == 0 && S_ISCHR(status.st_mode) && status.st_uid == 0)
        return fd;
    close(fd);
    return -1;
}

static int
release_reference(int fd, uint64_t token)
{
    struct pfioc_remove_token request = { .token_value = token, .refcount = 0 };
    return ioctl(fd, DIOCSTOPREF, &request) == 0 ? EX_OK : EX_OSERR;
}

#endif

int
main(int argc, char **argv)
{
    if (argc < 2)
        return EX_USAGE;
    const char *command = argv[1];
    uint64_t token = 0;
    if (argc == 2 && strcmp(command, "abi") == 0) {
        return printf("%08lx %08lx %08lx %08lx %zu\n",
            (unsigned long)DIOCSTARTREF, (unsigned long)DIOCSTOPREF,
            (unsigned long)DIOCSETIFFLAG, (unsigned long)DIOCCLRIFFLAG,
            sizeof(struct pfioc_iface)) > 0 && fflush(stdout) == 0 ? EX_OK : EX_IOERR;
    }
    if (argc == 2 && strcmp(command, "receipt-valid") == 0)
        return read_token(&token) ? EX_OK : EX_DATAERR;
#if defined(FOLIOME_PF_SMOKE_ONLY)
    return EX_NOPERM;
#else
    if (argc == 3 && strcmp(command, "identity") == 0)
        return publish_identity(argv[2]) ? EX_OK : EX_PROTOCOL;

    bool acquire = argc == 3 && strcmp(command, "acquire") == 0;
    bool release = argc == 3 && strcmp(command, "release") == 0;
    bool set_skip = argc == 2 && strcmp(command, "lo0-skip-on") == 0;
    bool clear_skip = argc == 2 && strcmp(command, "lo0-skip-off") == 0;
    bool find = argc == 5 && strcmp(command, "find-reference") == 0;
    bool status = argc == 2 && strcmp(command, "lo0-status") == 0;
    bool gone = argc == 5 && strcmp(command, "process-gone") == 0;
    bool idle = argc == 3 && strcmp(command, "executor-idle") == 0;
    uint64_t pid = 0, since = 0, usec = 0, uid = 0;
    if (idle && (!positive_number(argv[2], &uid) || uid < 503 || uid > 59999))
        return EX_PROTOCOL;
    if (gone && (!positive_number(argv[2], &pid) || pid > INT32_MAX ||
        !positive_number(argv[3], &since) ||
        (strcmp(argv[4], "0") != 0 && !positive_number(argv[4], &usec)) || usec >= 1000000))
        return EX_PROTOCOL;
    if (find && (!operation_name(argv[2]) || !positive_number(argv[3], &pid) ||
        pid > INT32_MAX || !positive_number(argv[4], &since) || !empty_witness()))
        return EX_PROTOCOL;
    if (!(acquire || release || set_skip || clear_skip || find || status || gone || idle))
        return EX_USAGE;
    if (getuid() != 0 || geteuid() != 0)
        return EX_NOPERM;

    if (gone)
        return process_gone((pid_t)pid, since, usec);
    if (idle)
        return executor_idle(uid);
    if (acquire) {
        char grant;
        if (!private_input() || !empty_witness() || !publish_identity(argv[2]) ||
            !read_frame(&grant, 1) || grant != 'G') {
            return EX_PROTOCOL;
        }
    }
    if (release && (!private_input() || !publish_identity(argv[2]) || !read_token(&token)))
        return EX_PROTOCOL;
    if ((set_skip || clear_skip) && if_nametoindex("lo0") == 0)
        return EX_UNAVAILABLE;

    char build[32] = {0};
    size_t build_length = sizeof(build);
    if (sysctlbyname("kern.osversion", build, &build_length, NULL, 0) != 0 ||
        build_length != sizeof("24G720") || memcmp(build, "24G720", sizeof("24G720")) != 0)
        return EX_UNAVAILABLE;

    int fd = open_pf();
    if (fd < 0)
        return EX_UNAVAILABLE;

    int result;
    if (acquire) {
        result = empty_witness() && ioctl(fd, DIOCSTARTREF, &token) == 0
            ? EX_OK : EX_OSERR;
        if (result == EX_OK && !write_witness(token)) {
            /* The parent keeps its durable intent until it verifies the outcome. */
            result = release_reference(fd, token) == EX_OK ? EX_IOERR : EX_TEMPFAIL;
        }
    } else if (find) {
        result = find_reference(fd, argv[2], (pid_t)pid, since);
    } else if (status) {
        result = loopback_status(fd);
    } else if (release) {
        result = release_reference(fd, token);
    } else {
        struct pfioc_iface request = {0};
        memcpy(request.pfiio_name, "lo0", sizeof("lo0"));
        request.pfiio_flags = PFI_IFLAG_SKIP;
        unsigned long operation = set_skip ? DIOCSETIFFLAG : DIOCCLRIFFLAG;
        result = ioctl(fd, operation, &request) == 0 ? EX_OK : EX_OSERR;
    }
    close(fd);
    return result;
#endif
}
