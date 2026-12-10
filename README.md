# Foliome: controlled local access

This fork develops a trusted local application for controlled reading of a source in Chrome. Its kernel mediates preparation sessions, filters page snapshots, controls permitted reads, and records decisions. An owner interface and an isolated executor channel are included. Preparation keeps the executor disconnected while the browser observes a pending sign-in. Preparation tracks the scan of each browser document separately. Ordinary page changes after sign-in can keep preparation open while known login values remain masked. Finish sign-in in the source window, then use the existing continuation action. Executor startup recognizes the stock macOS restriction on deleting the owner’s home directory. The local technical log traces preparation from browser startup through the first controlled read. When preparation stops unexpectedly, the owner window shows the failed phase and the log retains its preceding diagnostic events. The current implementation is an early local candidate, not a complete financial synchronization product.

The installer and one-shot boot job check the complete packet-filter rules and tables, SSH configuration, and local connection denials before recording the boundary for the current boot. They use a short-lived local listener and require a refused connection while it remains active. The executor checks direct DNS and HTTPS reachability to OpenAI when starting Codex. Any network client that supplies those routes to the executor account can provide connectivity. An unavailable external route closes the Codex path while the local application and its collection functions remain available. The first-install command below prepares the local application, the system boundary, and a Codex sign-in for the local executor. On macOS, the installer clears the system text encoding variable at startup and recognizes the system's confirmation that the executor has no sudo access with exit status 0 or 1. End-to-end acceptance uses the approved source in the owner's session on the intended Mac. Failure and interruption cases run in tests or CI with synthetic state. In CI, each browser scenario in the affected serial groups has its own timeout. Bank integrations, scheduled collection, transaction accounting, and the legacy dashboard are not part of the trusted application. The retained legacy source is not the trusted execution path; its standalone dashboard dependency manifests are not included.

For a source with a separate HTTPS sign-in origin, the owner can keep a private configuration file at `~/Library/Application Support/Foliome/data/source-login.json` with mode `0600`. It contains `sourceOrigin` and `authOrigin`, both exact HTTPS origins such as `https://cabinet.example` and `https://login.example`. The app reads the configuration at startup. Finish sign-in in the source window, return to the cabinet, then use the existing continuation action once. The agent can read only the source origin after confirmation.

Version 1.0.17 repaired the installed Codex size check and added a reviewed one-time transition from v1.0.16. Existing installations without the PF helper artifact contract require a separate trusted-base transition.

Version 1.0.24 adds two verified Cloudflare IPv4 ranges for Codex. An installation initialized on v1.0.16 with the approved v1.0.17 trusted base and v1.0.23 active application uses a reviewed one-time transition. The installer checks the complete packet-filter anchor and preserves the existing SSH configuration, keys, and application data.

Version 1.0.26 adds a read-only way to look up the outcome of an installation or recovery attempt. It uses the existing worker command and preserves the mixed v1.0.24 and v1.0.25 installation as its supported predecessor.

Version 1.0.27 switches the installed worker to direct Foliome tools for controlled reading. It follows v1.0.26 and uses its verified installed base.

Version 1.0.29 records an ordered sign-in diagnostic trace at Debug level. It records when the observer is ready, how manual sign-in evidence follows document changes, and what the app observes at confirmation. It supports the existing v1.0.27 trusted base.

## First install on macOS

Run this from the owner's administrator account in the Mac's local Terminal on Apple silicon. Use the reviewed command and the full 40-character Git commit SHA independently supplied by the release operator for the approved first release. Use that exact SHA on every retry. The release must have its version tag on that SHA and a successful release workflow for the tag. Stock Git must be available, Google Chrome must be installed, and the ChatGPT account or workspace must allow [Codex device-code sign-in](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices).

First installation replaces SSH configuration and managed authorization files and installs a packet-filter anchor and its startup job. Before running the command, check the current packet-filter state and the ownership, permissions, and ACLs of SSH paths. The installer expects mode 0711 on an existing managed SSH keys directory. An existing executor must pass the installer checks for its /bin/sh login shell, home permissions, and group membership against the installer's allowlist. On compatible macOS configurations the installer also verifies the local SSH access group and recognized inherited groups. Check that shared resources grant no additional access to owner data before installation. Use the reviewed transition to preserve the existing account, home directory, host key, and developer SSH access. Preserve the affected files and service states with a recovery path from the Mac's local Terminal.

After installation, verify the normal developer SSH connection and try controlled reading with the approved source. Verify the installed network allow and deny rules with harmless connection checks both before and after reboot. From the owner account, the following command checks the current boot record and loopback filter without administrator authorization:

```sh
(cd / && /usr/bin/env -i "/Library/Application Support/Foliome/base/node" --disable-sigusr1 \
  "/Library/Application Support/Foliome/base/install-platform.js" check-boundary)
```

Test failure and interruption cases in dev or CI.

Prepare `~/foliome-first-install.json` in the owner's private home with mode `0600`. Replace all illustrative values with the approved public key for the local `dev` account and the source settings supplied for this installation. Keep passwords, tokens, and private SSH keys out of this file. The installed boundary supplies the executor UID.

```json
{
  "developerPublicKey": "ssh-ed25519 APPROVED_DEVELOPER_PUBLIC_KEY",
  "source": {
    "url": "https://source.example.invalid/start",
    "sessionId": "example-session",
    "sourceId": "example-source",
    "accessId": "example-access",
    "instruction": "Read the approved source."
  }
}
```

Optionally prepare `~/foliome-archives` as a private directory (mode `0700`) containing the release files named `node`, `codex`, `playwrightCore`, and `pfHelper` (regular files, mode `0600`). Save the release asset `foliome-pf-arm64` as `pfHelper`. The files must be nonempty, with size limits of 128 MiB, 256 MiB, 32 MiB, and 1 MiB respectively. When the directory is absent, the installer downloads the release files under the owner account. A prepared directory with a missing or invalid file stops installation. Keep the originals for retries.

Replace `APPROVED_INITIAL_SHA` in the command below. For approved recovery of an interrupted v1.0.12 installation, change the fourth argument from `fresh` to `reuse-v1.0.12`. That path verifies the previous base and binds the existing executor to the approved SHA. It moves the former root files into a protected backup and keeps the executor identity, home, and developer SSH configuration. For a fresh installation, save the attempt ID printed before setup. Enter the administrator password at the Terminal prompt. Then open the official device sign-in link shown by Codex and complete sign-in in the browser. The command opens Foliome after the sign-in attempt. A failed Codex sign-in leaves the local application available.

```sh
/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C HOME=/dev/null \
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
  GIT_ALLOW_PROTOCOL=https /bin/sh -se -- 'APPROVED_INITIAL_SHA' "$HOME/foliome-first-install.json" "$HOME/foliome-archives" fresh <<'FOLIOME'
sha=$1
input=$2
# Initial installation observation
initial_result() {
  /usr/bin/perl - "$@" <<'INITIAL_RESULT'
use strict;
use warnings;
use Fcntl qw(O_CREAT O_EXCL O_NOFOLLOW O_RDONLY O_WRONLY);
my ($action, $dir, $id) = @ARGV;
my $unknown = "The result of this installation attempt is not confirmed.\n";
sub fail { print $unknown if $action eq 'show'; exit($action eq 'validate' ? 1 : 0); }
$id =~ /\A[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\z/ or fail();
if ($action eq 'validate') { exit 0; }
if ($action eq 'record' && !lstat($dir)) { mkdir($dir, 0700) or fail(); }
my @d = lstat($dir);
@d && -d _ && $d[4] == $< && ($d[2] & 07777) == 0700 or fail();
my $path = "$dir/$id";
my $expected = "foliome-initial-install-result-v1\n$id\n";
if ($action eq 'record') {
  my $temp = "$dir/.$id.$$";
  sysopen(my $out, $temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or fail();
  my $ok = print($out $expected);
  $ok = close($out) && $ok;
  link($temp, $path) if $ok;
  unlink($temp);
  exit 0;
}
$action eq 'show' or fail();
my @s = lstat($path);
@s && -f _ && $s[4] == $< && ($s[2] & 07777) == 0600 && $s[7] == length($expected) or fail();
sysopen(my $in, $path, O_RDONLY | O_NOFOLLOW) or fail();
my @opened = stat($in);
@opened && $opened[0] == $s[0] && $opened[1] == $s[1] && -f $in &&
  $opened[4] == $< && ($opened[2] & 07777) == 0600 && $opened[7] == length($expected) or fail();
my $bytes = '';
while (length($bytes) <= length($expected)) {
  my $n = sysread($in, my $chunk, length($expected) + 1 - length($bytes));
  defined($n) or fail();
  last if $n == 0;
  $bytes .= $chunk;
}
close($in) && $bytes eq $expected or fail();
print "This installation attempt completed.\n";
INITIAL_RESULT
}
record_initial_result() { initial_result record "$1" "$2"; }
show_initial_result() { initial_result show "$1" "$2"; }
# End initial installation observation
owner_home=${input%/*}
results="$owner_home/Library/Application Support/Foliome/data/initial-install-results"
if [ "${4-}" = status ]; then
  show_initial_result "$results" "${5-}"
  exit 0
fi
attempt=
if [ "${4-}" = fresh ]; then
  candidate=$(/usr/bin/uuidgen 2>/dev/null) || candidate=
  if [ -n "$candidate" ] && initial_result validate '' "$candidate"; then
    attempt=$candidate
    /usr/bin/printf 'Installation attempt ID: %s\n' "$attempt" || :
  fi
fi
case "$sha" in *[!0-9a-f]*|'') echo 'Use the approved 40-character SHA.' >&2; exit 1 ;; esac
[ "${#sha}" -eq 40 ] || { echo 'Use the approved 40-character SHA.' >&2; exit 1; }
umask 077
cd /
work=$(/usr/bin/mktemp -d /private/tmp/foliome-first.XXXXXXXX)
trap '/bin/rm -rf -- "$work"' 0
trap 'exit 1' HUP INT TERM
if [ -e "$3" ] || [ -L "$3" ]; then
  [ ! -L "$3" ] && [ -d "$3" ] && [ "$(/usr/bin/stat -f %Lp "$3" 2>/dev/null)" = 700 ] || {
    echo 'Invalid prepared archive directory; fix it and retry.' >&2; exit 1;
  }
  /bin/mkdir -m 700 "$work/archives" 2>/dev/null || {
    echo 'Cannot prepare archive copy; fix the prepared archives and retry.' >&2; exit 1;
  }
  for name in node codex playwrightCore pfHelper; do
    case "$name" in
      node) limit=134217728 ;;
      codex) limit=268435456 ;;
      playwrightCore) limit=33554432 ;;
      pfHelper) limit=1048576 ;;
    esac
    file=$3/$name
    [ ! -L "$file" ] && [ -f "$file" ] && [ "$(/usr/bin/stat -f %Lp "$file" 2>/dev/null)" = 600 ] || {
      echo "Invalid prepared archive $name; replace or fix it and retry." >&2; exit 1;
    }
    size=$(/usr/bin/stat -f %z "$file" 2>/dev/null) || {
      echo "Cannot check prepared archive $name; replace or fix it and retry." >&2; exit 1;
    }
    [ "$size" -gt 0 ] && [ "$size" -le "$limit" ] 2>/dev/null || {
      echo "Invalid size for prepared archive $name; replace or fix it and retry." >&2; exit 1;
    }
    /bin/cp -p -- "$file" "$work/archives/$name" 2>/dev/null || {
      echo "Cannot copy prepared archive $name; replace or fix it and retry." >&2; exit 1;
    }
  done
fi
git_object_store() {
  /usr/bin/git --no-optional-locks --no-replace-objects -C "$work" \
    -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always \
    -c credential.helper= -c http.followRedirects=false -c http.sslVerify=true -c http.proxy= \
    -c fetch.fsckObjects=true "$@"
}
git_object_store init --quiet --bare --template= --object-format=sha1
git_object_store fetch --quiet --no-tags --depth=1 --no-recurse-submodules \
  --no-auto-maintenance --no-write-fetch-head -- https://github.com/daniilmann/foliome.git "$sha"
git_object_store cat-file commit "$sha" > "$work/commit"
[ "$(git_object_store hash-object -t commit --stdin < "$work/commit")" = "$sha" ]
git_object_store fsck --strict --no-reflogs --no-dangling "$sha"
git_object_store ls-tree --full-tree -r -z "$sha" -- base/bootstrap-root.pl > "$work/entry"
blob=$(/usr/bin/perl -0777 -ne 'if (/\A100644 blob ([a-f0-9]{40})\tbase\/bootstrap-root\.pl\0\z/) { print $1 } else { exit 1 }' "$work/entry")
[ "${#blob}" -eq 40 ]
git_object_store cat-file blob "$blob" > "$work/bootstrap-root.pl"
[ "$(git_object_store hash-object -t blob --stdin < "$work/bootstrap-root.pl")" = "$blob" ]
if /usr/bin/env -i /usr/bin/perl "$work/bootstrap-root.pl" --owner "$sha" "$input" "$work" "$4"; then
  if [ -n "$attempt" ]; then
    record_initial_result "$results" "$attempt" || :
  fi
else
  exit $?
fi
FOLIOME
```

To look up a fresh attempt after closing Terminal, run the same complete command with the fourth argument `status` and add the saved attempt ID as the fifth argument. The SHA may remain `APPROVED_INITIAL_SHA`; the input path must be the same. This lookup does not start installation or ask for a password. A completed result means that this attempt's checked bootstrap returned successfully; it does not confirm current readiness. An unknown result includes missing or damaged records and attempts whose result was not saved. Recovery attempts are not recorded.

Release downloads have no programmed time limit; press Ctrl+C to cancel.

The installer checks the approved Git objects before loading the installer and obtains a signed Node binary without npm. It prepares the owner stage, installs the exact approved dispatcher through one administrator authorization, and independently checks the release again under root. The first release's workflow and CI file hashes are recorded under root ownership.

If inputs or verification fail, check the approved SHA, the private file's format and permissions, and the release status. For a cancelled password prompt, interruption, or failed sign-in, rerun the same command with the same SHA and keys. If an installed dispatcher or existing keys differ, stop and report the error code to the release operator. A valid existing source configuration is preserved. If only the Codex sign-in failed after system installation, resume it from the owner Terminal without another administrator authorization. Use the same approved SHA and private input file. A network client that supplies the required routes can be started first.

```sh
(cd / && /usr/bin/env -i "/Library/Application Support/Foliome/base/node" --disable-sigusr1 \
  "/Library/Application Support/Foliome/base/first-install.js" finish \
  'APPROVED_INITIAL_SHA' "$HOME/foliome-first-install.json")
```

If first installation reports `boundary-pf-busy`, TCP port 49151 on 127.0.0.1 is occupied. Free the port and rerun the same command with the same SHA and keys.

In Finder, open `~/Library/Application Support/Foliome/app/Система.app` to launch Foliome. To return to the previous release, hold Option (⌥) while opening **Система** and keep it held until the launcher dialog appears. Select **Вернуть и подтвердить** to confirm. The launcher asks for an administrator password only if the rollback changes system files.

You can also launch Foliome from Terminal. Add `--previous` to open the same rollback dialog.

```sh
"/Library/Application Support/Foliome/base/launch"
```

## Recover an installed v1.0.16

Use the recovery command reviewed by the release operator. The command binds the source release, target Git SHA, and SHA-256 of the recovery script. Supply the four prepared release archives as for first installation. Close the Foliome window before starting the transition. The command verifies the prepared release and runs the owner preflight before macOS asks for one administrator confirmation.

```sh
/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C HOME=/dev/null \
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
  GIT_ALLOW_PROTOCOL=https /bin/sh -se -- 'APPROVED_TARGET_SHA' 'APPROVED_TARGET_VERSION' \
    'APPROVED_RECOVERY_SHA256' "$HOME/foliome-archives" "$HOME/foliome-first-install.json" <<'FOLIOME'
from=d9a712c05abf8f92f5824b61ef84b1764ef8b812
target=$1
version=$2
hash=$3
case "$target" in *[!0-9a-f]*|'') exit 1 ;; esac
case "$hash" in *[!0-9a-f]*|'') exit 1 ;; esac
[ "${#target}" -eq 40 ] && [ "${#hash}" -eq 64 ]
umask 077
cd /
work=$(/usr/bin/mktemp -d /private/tmp/foliome-recovery.XXXXXXXX)
trap '/bin/rm -rf -- "$work"' 0
trap 'exit 1' HUP INT TERM
git_object_store() {
  /usr/bin/git --no-optional-locks --no-replace-objects -C "$work" \
    -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always \
    -c credential.helper= -c http.followRedirects=false -c http.sslVerify=true -c http.proxy= \
    -c fetch.fsckObjects=true "$@"
}
git_object_store init --quiet --bare --template= --object-format=sha1
git_object_store fetch --no-tags --depth=1 --no-recurse-submodules --no-auto-maintenance \
  --no-write-fetch-head -- https://github.com/daniilmann/foliome.git "$target"
git_object_store fsck --strict --no-reflogs --no-dangling "$target"
git_object_store archive --format=tar --output="$work/tree.tar" "$target" base core/domain scripts/runtime-recovery.js
/bin/mkdir -m 700 "$work/tree"
/usr/bin/tar -xf "$work/tree.tar" -C "$work/tree"
script=$work/tree/scripts/runtime-recovery.js
/bin/chmod 700 "$work/tree" "$work/tree/scripts"
/bin/chmod 600 "$script"
[ "$(/usr/bin/shasum -a 256 "$script" | /usr/bin/cut -d ' ' -f 1)" = "$hash" ]
case "$version" in *[!0-9.]*|'') exit 1 ;; esac
root_program=$(
  /usr/bin/printf 'my ($source, $target, $version, $digest) = ("%s", "%s", "%s", "%s");\n' \
    "$from" "$target" "$version" "$hash"
  /bin/cat <<'ROOT_CHECK'
use strict;
use warnings;
use Digest::SHA qw(sha256_hex);
use Fcntl qw(O_CREAT O_EXCL O_NOFOLLOW O_NONBLOCK O_RDONLY O_WRONLY);
use File::Temp qw(tempdir);
use JSON::PP ();
umask 0077;
sub fail { die "recovery-bootstrap\n"; }
$^O eq 'darwin' && $< == 0 && $> == 0 && @ARGV == 1 or fail();
my ($work) = $ARGV[0] =~ m{\A(/private/tmp/foliome-recovery\.[A-Za-z0-9]{8})/tree/scripts/runtime-recovery\.js\z};
my $initial = 'd9a712c05abf8f92f5824b61ef84b1764ef8b812';
my $network = $source eq '2899de2966a9f245eeebbbddab6171aea3c4cff6';
my $source_version = $network ? '1.0.17' : '1.0.16';
my $prior_app = $network ? 'c2563d379dc802c0fb3d0ec6bc34b6ba6659f36c' : $initial;
my $prior_version = $network ? '1.0.23' : '1.0.16';
defined($work) && ($source eq $initial || ($network && $version eq '1.0.24')) &&
  $target =~ /\A[a-f0-9]{40}\z/ && $target ne $source &&
  (!$network || ($target ne $initial && $target ne $prior_app)) &&
  $version =~ /\A(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\z/ &&
  $digest =~ /\A[a-f0-9]{64}\z/ or fail();

sub acl {
  my ($path, $stock) = @_;
  open(my $ls, '-|', '/bin/ls', '-lde', $path) or fail();
  <$ls>;
  while (<$ls>) { $stock && /\A\s*\d+: group:everyone deny delete\n\z/ or fail(); }
  close($ls) or fail();
}

sub open_protected {
  my ($file, $mode) = @_;
  sysopen(my $fd, $file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or fail();
  my @s = stat($fd);
  @s && -f $fd && $s[3] == 1 && $s[4] == 0 && $s[5] == 0 &&
    ($s[2] & 07777) == $mode or fail();
  acl($file, 0);
  binmode($fd);
  return $fd;
}

sub read_bounded {
  my ($fd, $limit) = @_;
  my $bytes = '';
  while (1) {
    my $n = sysread($fd, my $chunk, 16384);
    defined($n) or fail();
    last unless $n;
    $bytes .= $chunk;
    length($bytes) <= $limit or fail();
  }
  close($fd) && length($bytes) > 0 or fail();
  return $bytes;
}

my @console = lstat('/dev/console');
@console && -c _ && $console[4] >= 501 or fail();
my $system = '/Library/Application Support/Foliome';
my $admin = "$system/.install";
for my $dir ('/', '/Library', '/Library/Application Support', $system, $admin, "$system/base") {
  my @s = lstat($dir);
  @s && -d _ && $s[4] == 0 && ($s[2] & 07022) == 0 or fail();
  acl($dir, $dir eq '/' || $dir eq '/Library' || $dir eq '/Library/Application Support');
}
my @admin = lstat($admin);
($admin[2] & 07777) == 0700 && $admin[5] == 0 or fail();
my $active = "$system/installation-release.json";
my $fence = "$system/.update-pending";
my $pending = lstat($fence);
if ($network && $pending) {
  my $fd = open_protected($fence, 0644);
  my @s = stat($fd);
  @s && $s[7] == 0 && close($fd) or fail();
}
my $authority_file = $active;
my $fallback;
my $journal;
if ($network && $pending && lstat("$admin/pending.json")) {
  $journal = JSON::PP::decode_json(
    read_bounded(open_protected("$admin/pending.json", 0600), 1048576)
  );
}
sub verify_plan {
  my ($plan) = @_;
  ref($plan) eq 'HASH' && $plan->{kind} eq 'update' && $plan->{current} eq $prior_app &&
    $plan->{sha} eq $target && $plan->{fromVersion} eq $prior_version && $plan->{version} eq $version &&
    $plan->{password} or fail();
}
verify_plan($journal->{activation}) if $journal;
if (!lstat($active)) {
  $!{ENOENT} && $pending or fail();
  my $journal = JSON::PP::decode_json(
    read_bounded(open_protected("$admin/pending.json", 0600), 1048576)
  );
  verify_plan($journal->{activation});
  my @authority_ops = grep { $_->{target} eq $active } @{$journal->{operations}};
  @authority_ops == 1 or fail();
  my $op = $authority_ops[0];
  $op->{token} =~ /\A[a-f0-9]{32}\z/ && ref($op->{before}) eq 'ARRAY' &&
    @{$op->{before}} == 2 or fail();
  $authority_file = "$system/.foliome-install-$op->{token}.old";
  $fallback = $op->{before};
}
my $authority_fd = open_protected($authority_file, 0644);
if ($fallback) {
  my @s = stat($authority_fd);
  @s && $s[0] == $fallback->[0] && $s[1] == $fallback->[1] or fail();
}
my $authority_bytes = read_bounded($authority_fd, 131072);
my $authority = JSON::PP::decode_json($authority_bytes);
$authority->{initialSha} eq $initial && $authority->{ownerUid} == $console[4] &&
  (($authority->{sha} eq $source && $authority->{version} eq $source_version) ||
    ($authority->{sha} eq $target && $authority->{version} eq $version && $pending)) or fail();

my $reader = "$system/base/read-release-file.pl";
sha256_hex(read_bounded(open_protected($reader, 0644), 131072)) eq
  'c35ad0aa84ba9bbada85168df27947a97b228723eef3a19c1e9aabacf3e44a67' or fail();
open(my $input, '-|', '/usr/bin/perl', $reader, $work, 'tree/scripts/runtime-recovery.js',
  $console[4], '600', '131072') or fail();
binmode($input);
my $bytes = read_bounded($input, 131072);
sha256_hex($bytes) eq $digest or fail();

my $node = "$system/base/node";
my $node_fd = open_protected($node, 0755);
my @node = stat($node_fd);
$node[7] > 0 && $node[7] <= 268435456 &&
  Digest::SHA->new(256)->addfile($node_fd, 'b')->hexdigest eq $authority->{runtime}{node} &&
  close($node_fd) or fail();
system('/usr/bin/codesign', '--verify', '--strict', '--check-notarization', '-R',
  '=anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "HX7739G8FX"',
  $node) == 0 or fail();
if ($network && !$journal) {
  # Read the activation marker as the owner using only the installed trusted base.
  for my $file ('install-platform.js', 'install-owner.js') {
    close(open_protected("$system/base/$file", 0644)) or fail();
  }
  my $marker_check = <<'MARKER_CHECK';
const base = '/Library/Application Support/Foliome/base';
const { localOwner, run } = require(base + '/install-platform.js');
(async () => {
  const [target, prior, expected, uid] = process.argv.slice(1);
  const owner = await localOwner();
  if (String(owner.uid) !== uid) throw Error();
  const raw = await run(base + '/node', [
    '--disable-sigusr1', base + '/install-owner.js', 'activation-status', target,
  ], { uid: owner.uid, gid: owner.gid });
  const state = JSON.parse(raw);
  if (state.current !== expected || (expected === target && state.previous !== prior))
    throw Error();
})().catch(() => { process.exitCode = 1; });
MARKER_CHECK
  my $expected = $authority->{sha} eq $target ? $target : $prior_app;
  chdir '/' or fail();
  system('/usr/bin/env', '-i', $node, '--disable-sigusr1', '-e', $marker_check,
    $target, $prior_app, $expected, $console[4]) == 0 or fail();
}
my $sandbox = tempdir('runtime-recovery-XXXXXXXX', DIR => $admin, CLEANUP => 1);
sub write_private {
  my ($file, $content) = @_;
  sysopen(my $out, $file, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0600) or fail();
  binmode($out) && (print {$out} $content) && close($out) or fail();
}
my $program = "$sandbox/runtime-recovery.js";
write_private("$sandbox/authority.json", $authority_bytes);
write_private($program, $bytes);
sha256_hex(read_bounded(open_protected($program, 0600), 131072)) eq $digest or fail();
chdir '/' or fail();
my $status = system('/usr/bin/env', '-i', $node, '--disable-sigusr1', $program,
  'apply', $source, $target, $version);
exit($status == 0 ? 0 : 1);
ROOT_CHECK
)
node='/Library/Application Support/Foliome/base/node'
decision=$(/usr/bin/env -i "$node" --disable-sigusr1 "$script" prepare "$from" "$target" "$version" "$hash" "$4")
case "$decision" in
  authorize) /usr/bin/sudo -- /usr/bin/env -i /usr/bin/perl -e "$root_program" -- "$script" ;;
  complete) ;;
  *) exit 1 ;;
esac
if [ "$decision" = complete ] && [ "$from" = 2899de2966a9f245eeebbbddab6171aea3c4cff6 ]; then
  exit 0
fi
/usr/bin/env -i "$node" --disable-sigusr1 "$script" finish "$from" "$target" "$version" "$hash" "$4"
if [ "$from" = d9a712c05abf8f92f5824b61ef84b1764ef8b812 ]; then
  /usr/bin/env -i "$node" --disable-sigusr1 '/Library/Application Support/Foliome/base/first-install.js' finish "$target" "$5"
fi
FOLIOME
```

Use the same release and archives to resume an interrupted transition. After the system step, complete Codex device sign-in if prompted. The recovery preserves your configuration and data. Reopen Foliome and complete the packet-filter and controlled-reading checks above.

## Install v1.0.24 on the approved v1.0.17 base

The release operator prepares the command above with the fixed source line `from=2899de2966a9f245eeebbbddab6171aea3c4cff6`, the target version `1.0.24`, and the separately approved target Git SHA and recovery script SHA-256. The four prepared release archives are the final argument for this transition. Close the Foliome window and run the complete command supplied by the release operator. macOS asks for one administrator confirmation after the application preflight. If execution is interrupted, run the same command with the same archives. If it reports a restored update failure, run it again to apply the release to the restored source installation.

Foliome v1.0.25 installs as a regular app update on the v1.0.24 trusted base. Codex Exec 0.167.0 can discover and call the three read-only preparation tools (`current_task`, `snapshot`, and `readText`) under the existing Codex approval settings. Foliome validates and discards the MCP transport metadata at the channel and applies its existing authorization checks to each call.

Development uses Node.js 26.13.1 and the locked dependencies: `npm ci --ignore-scripts`, followed by `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, `npm run test:stand`, and `npm run test:attacks`. The stand uses system Google Chrome and synthetic pages on macOS.

For the earlier project, see the [fixed upstream README](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/README.md), including its legacy setup, workflows, and documentation. Its attachments remain available at that revision: [icon](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/assets/leaf-icon.png), [architecture](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/architecture-flow.png), [browser automation](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/browser-automation.png), [comparison](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/computer-use-comparison.png), [financial statement sample](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/pfs-sample.pdf), and [statement sample](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/statements-sample.pdf).
