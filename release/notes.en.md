# Foliome 1.0.14

Release checks give each browser scenario an independent timeout. All scenarios remain in the release check.

The installer handles macOS IPv4 route tables up to 32 MiB, including scoped bridges and tunnels with link-layer next hops. It tests the physical gateway when present, verifies the full packet filter policy, and uses quiet OpenSSH output for exact local host-key verification before activation.

The installer and executor launch now verify the packet filter with a short-lived loopback listener. The check requires a refused connection while that listener is active; a successful connection or an unavailable listener blocks the operation.

The installer also compares the loaded rules and tables with the trusted policy and checks network effects under the owner and executor identities before the loopback probe. A network check failure reports `boundary-pf-effects`; a busy probe port is reported separately. This release is for first installation only. An active v1.0.9 launcher rejects it before any system changes. A transition from that trusted base requires a separately planned trusted-base transition.

First installation recognizes the system's exact confirmation that the executor has no sudo access when it exits with status 0 or 1. Permission listings and unexpected responses still fail the check.

First installation can reuse a complete private owner archive directory. Otherwise each archive is downloaded once under the owner account. Root independently checks the release and archive bytes. Release downloads have no programmed time limit.

The development dependency lock was updated for the dependency security check.

First installation on Apple silicon now clears the text encoding variable that macOS can add to an empty installer environment. The installer rejects any remaining variables and verifies the approved commit SHA again on each run.

Finish signing in in the source window, then confirm once in the owner window. If Foliome still sees sign-in controls or has not observed a sign-in action, the owner window explains where to finish and keeps the preparation open. Some sources can display the same page while sign-in is pending and after it completes. In that case Foliome relies on your confirmation.

This local release includes a trusted kernel for preparation sessions and controlled page reads, filtered text and PNG snapshots, an owner interface, an executor channel, and decision records. It also includes installation and update components and synthetic stand and boundary tests.

The installer supports reusing a compatible existing executor account on Apple silicon. Installation, reboot checks, and authenticated Codex acceptance on the owner's Mac remain to be completed. Financial synchronization, transaction accounting, scheduled collection, and the legacy dashboard are not provided by the trusted application. Legacy source remains available for reference.
