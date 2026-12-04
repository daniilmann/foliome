# Foliome 1.0.17

This release fixes the installed Codex size check. Both SSH admission and system updates use the same size limit as extraction and still verify the digest of the signed executable. A reviewed recovery command upgrades the installed v1.0.16 through the regular transaction and preserves the executor identity, keys, owner data, and packet-filter recovery records.

The installer verifies and stages the manifest-pinned PF helper together with the other three release artifacts.

Release checks give each browser scenario an independent timeout. All scenarios remain in the release check. The PF helper is cross-built on the macOS Intel runner. The release checks verify its ARM64 architecture and the manifest hash. An Intel-only smoke binary checks the ABI constants and receipt parser.

The installer handles macOS IPv4 route tables up to 32 MiB, including scoped bridges and tunnels with link-layer next hops. It tests the physical gateway when present, verifies the full packet filter policy, and uses quiet OpenSSH output for exact local host-key verification before activation.

The installer and executor launch now verify the packet filter with a short-lived loopback listener. The check requires a refused connection while that listener is active; a successful connection or an unavailable listener blocks the operation.

The installer and boot job verify the live rules, tables, and local SSH boundary before publishing a boot-specific record. Both executor SSH entry points require that record and a local packet-filter probe. The boot job runs without external DNS or HTTPS. Codex checks direct OpenAI reachability under the executor identity when it starts. If a network client is in use, it must supply direct DNS and HTTPS connectivity to the executor account. The local application opens even when Codex sign-in fails. Sign-in alone can be resumed without administrator authorization after the system installation has completed.

An interrupted installation can be rolled back through its protected journal. Foliome acquires and releases its own PF reference and restores only its verified anchor, tables, and loopback change. This first-install release also supports an explicitly approved recovery from an interrupted v1.0.12 installation. It retains the former system foundation as a protected backup and preserves the verified executor account and home. Updating an active older base requires a separately planned transition.

First installation recognizes the system's exact confirmation that the executor has no sudo access when it exits with status 0 or 1. Permission listings and unexpected responses still fail the check.

First installation can reuse a complete private owner archive directory. Otherwise each archive is downloaded once under the owner account. Root independently checks the release and archive bytes. Release downloads have no programmed time limit.

The development dependency lock was updated for the dependency security check.

First installation on Apple silicon now clears the text encoding variable that macOS can add to an empty installer environment. The installer rejects any remaining variables and verifies the approved commit SHA again on each run.

Finish signing in in the source window, then confirm once in the owner window. If Foliome still sees sign-in controls or has not observed a sign-in action, the owner window explains where to finish and keeps the preparation open. Some sources can display the same page while sign-in is pending and after it completes. In that case Foliome relies on your confirmation.

This local release includes a trusted kernel for preparation sessions and controlled page reads, filtered text and PNG snapshots, an owner interface, an executor channel, and decision records. It also includes installation and update components and synthetic stand and boundary tests.

The installer supports reusing a compatible existing executor account on Apple silicon. Local fixtures exercise the journal and boot checks. Installation recovery, live PF checks before and after reboot, and authenticated Codex acceptance on the owner's Mac remain to be completed. Financial synchronization, transaction accounting, scheduled collection, and the legacy dashboard are not provided by the trusted application. Legacy source remains available for reference.
