# Foliome: controlled local access

This fork develops a trusted local application for controlled reading of a source in Chrome. Its kernel mediates preparation sessions, filters page snapshots, controls permitted reads, and records decisions. An owner interface and an isolated executor channel are included. Preparation keeps the executor disconnected while the browser observes a pending sign-in. Finish sign-in in the source window, then use the existing continuation action. The current implementation is an early local candidate, not a complete financial synchronization product.

The installer and one-shot boot job check the complete packet-filter rules and tables, SSH configuration, and local connection denials before recording the boundary for the current boot. They use a short-lived local listener and require a refused connection while it remains active. The executor checks direct DNS and HTTPS reachability to OpenAI when starting Codex. Any network client that supplies those routes to the executor account can provide connectivity. An unavailable external route closes the Codex path while the local application and its collection functions remain available. The first-install command below prepares the local application, the system boundary, and a Codex sign-in for the local executor. On macOS, the installer clears the system text encoding variable at startup and recognizes the system's confirmation that the executor has no sudo access with exit status 0 or 1. End-to-end acceptance uses the approved source in the owner's session on the intended Mac. Failure and interruption cases run in tests or CI with synthetic state. In CI, each browser scenario in the affected serial groups has its own timeout. Bank integrations, scheduled collection, transaction accounting, and the legacy dashboard are not part of the trusted application. The retained legacy source is not the trusted execution path; its standalone dashboard dependency manifests are not included.

This release repairs the installed Codex size check and supports a reviewed one-time transition from v1.0.16. The size limit for the extracted executable matches the publisher verification limit. Existing installations without the PF helper artifact contract require a separate trusted-base transition.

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

Replace `APPROVED_INITIAL_SHA` in the command below. For approved recovery of an interrupted v1.0.12 installation, change the fourth argument from `fresh` to `reuse-v1.0.12`. That path verifies the previous base and binds the existing executor to the approved SHA. It moves the former root files into a protected backup and keeps the executor identity, home, and developer SSH configuration. Enter the administrator password at the Terminal prompt. Then open the official device sign-in link shown by Codex and complete sign-in in the browser. The command opens Foliome after the sign-in attempt. A failed Codex sign-in leaves the local application available.

```sh
/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C HOME=/dev/null \
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
  GIT_ALLOW_PROTOCOL=https /bin/sh -se -- 'APPROVED_INITIAL_SHA' "$HOME/foliome-first-install.json" "$HOME/foliome-archives" fresh <<'FOLIOME'
sha=$1
input=$2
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
/usr/bin/env -i /usr/bin/perl "$work/bootstrap-root.pl" --owner "$sha" "$input" "$work" "$4"
FOLIOME
```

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
/bin/chmod 600 "$script"
[ "$(/usr/bin/shasum -a 256 "$script" | /usr/bin/cut -d ' ' -f 1)" = "$hash" ]
node='/Library/Application Support/Foliome/base/node'
/usr/bin/env -i "$node" --disable-sigusr1 "$script" prepare "$from" "$target" "$version" "$hash" "$4"
/usr/bin/env -i "$node" --disable-sigusr1 '/Library/Application Support/Foliome/base/first-install.js' finish "$target" "$5"
FOLIOME
```

Use the same release and archives to resume an interrupted transition. After the system step, complete Codex device sign-in if prompted. The recovery preserves your configuration and data. Reopen Foliome and complete the packet-filter and controlled-reading checks above.

Development uses Node.js 26.13.1 and the locked dependencies: `npm ci --ignore-scripts`, followed by `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, `npm run test:stand`, and `npm run test:attacks`. The stand uses system Google Chrome and synthetic pages on macOS.

For the earlier project, see the [fixed upstream README](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/README.md), including its legacy setup, workflows, and documentation. Its attachments remain available at that revision: [icon](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/assets/leaf-icon.png), [architecture](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/architecture-flow.png), [browser automation](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/browser-automation.png), [comparison](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/computer-use-comparison.png), [financial statement sample](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/pfs-sample.pdf), and [statement sample](https://github.com/daniilmann/foliome/blob/a9a6d99e4cba4ac054e4ccbd7d3be7904ff053de/docs/statements-sample.pdf).
