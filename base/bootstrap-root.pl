use strict;
use warnings;
use Fcntl qw(:flock O_CREAT O_DIRECTORY O_NOFOLLOW O_NONBLOCK O_RDONLY O_RDWR O_EXCL O_WRONLY);
use POSIX ();
use Digest::SHA qw(sha1_hex);
use File::Path qw(remove_tree);
use File::Temp qw(tempdir);
use IO::Handle ();
use JSON::PP qw(decode_json);

# Trust entry provisioned by the administrator independently of the release.
# Run with stock Perl, an empty environment and exactly the approved Git SHA.
my $root = '/Library/Application Support/Foliome';
my $base = "$root/base";
my $node = "$base/node";
my $entry = "$base/install-root.js";
my @modules = qw(
  activation-state.js first-install.js installation-release.js install-owner.js install-platform.js
  install-production.js install-root.js install-transaction.js launch launcher.js pf-reference.js publisher-verification.js
  read-release-file.pl release-materialization.js release-observation.js release-origin.js
  release-pipeline.js system-install-layout.js
);
my %domain = ('release.ts' => 'release-policy.ts', 'installed-config.ts' => 'installed-config.ts');

sub refuse { die "install-bootstrap\n"; }

sub file_bytes {
  my ($file, $limit) = @_;
  sysopen(my $handle, $file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or refuse();
  my @s = stat($handle);
  @s && -f $handle && $s[3] == 1 && $s[7] <= $limit or refuse();
  binmode($handle);
  my $bytes = '';
  while (1) {
    my $n = sysread($handle, my $chunk, 16384);
    defined($n) or refuse();
    last unless $n;
    $bytes .= $chunk;
    length($bytes) <= $limit or refuse();
  }
  length($bytes) == $s[7] && close($handle) or refuse();
  return $bytes;
}

sub info {
  my ($file, $expected, $directory) = @_;
  my @s = lstat($file);
  @s && ($directory ? -d _ : (-f _ && $s[3] == 1)) &&
    $s[4] == 0 && $s[5] == 0 && ($s[2] & 07777) == $expected or refuse();
}

sub command {
  my $status = system {$_[0]} @_;
  $status == 0 or refuse();
}

sub capture {
  my ($limit, @args) = @_;
  open(my $child, '-|', @args) or refuse();
  binmode($child);
  my $bytes = '';
  while (1) {
    my $n = sysread($child, my $chunk, 65536);
    defined($n) or refuse();
    last unless $n;
    $bytes .= $chunk;
    length($bytes) <= $limit or refuse();
  }
  close($child) or refuse();
  return $bytes;
}

sub exclusive_write {
  my ($file, $bytes) = @_;
  sysopen(my $out, $file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or refuse();
  binmode($out);
  print $out $bytes or refuse();
  $out->sync() or refuse();
  close($out) or refuse();
}

sub sync_directory {
  my ($dir) = @_;
  sysopen(my $handle, $dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or refuse();
  $handle->sync() or refuse();
  close($handle) or refuse();
}

sub sha256_file {
  my ($file, $limit) = @_;
  sysopen(my $handle, $file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or refuse();
  my @s = stat($handle);
  @s && -f $handle && $s[3] == 1 && $s[7] > 0 && $s[7] <= $limit or refuse();
  binmode($handle);
  my $digest = Digest::SHA->new(256)->addfile($handle)->hexdigest;
  close($handle) or refuse();
  return $digest;
}

sub signed_node {
  my ($file) = @_;
  command('/usr/bin/codesign', '--verify', '--strict', '--check-notarization', '-R',
    '=anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "HX7739G8FX"', $file);
  command('/usr/sbin/spctl', '-a', '-t', 'install', '--ignore-cache', '--no-cache', $file);
}

sub assemble {
  my ($scratch, $sha, $self, $owner, $work, $owner_uid, $download_node) = @_;
  my $new = "$scratch/base";
  my $repo = "$scratch/git";
  mkdir($repo, 0700) or refuse();
  my @git = ('/usr/bin/git', '--no-optional-locks', '--no-replace-objects', '-C', $repo,
    '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always', '-c', 'credential.helper=',
    '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', '-c', 'http.proxy=',
    '-c', 'fetch.fsckObjects=true');
  mkdir($new, 0700) or refuse();
  {
    local %ENV = (PATH => '/usr/bin:/bin', HOME => '/dev/null', LC_ALL => 'C',
      GIT_CONFIG_NOSYSTEM => '1', GIT_CONFIG_GLOBAL => '/dev/null',
      GIT_TERMINAL_PROMPT => '0', GIT_ALLOW_PROTOCOL => 'https');
    command(@git, 'init', '--bare', '--template=', '--object-format=sha1');
    command(@git, 'fetch', '--no-tags', '--depth=1', '--no-recurse-submodules',
      '--no-auto-maintenance', '--no-write-fetch-head', '--',
      'https://github.com/daniilmann/foliome.git', $sha);
    my $commit = capture(1048576, @git, 'cat-file', 'commit', $sha);
    sha1_hex('commit ' . length($commit) . "\0" . $commit) eq $sha or refuse();
    command(@git, 'fsck', '--strict', '--no-reflogs', '--no-dangling', $sha);

    my $blob = sub {
      my ($name) = @_;
      my $record = capture(4096, @git, 'ls-tree', '--full-tree', '-r', '-z', $sha, '--', $name);
      $record =~ /\A100644 blob ([a-f0-9]{40})\t\Q$name\E\0\z/ or refuse();
      my $hash = $1;
      my $bytes = capture(8 * 1024 * 1024, @git, 'cat-file', 'blob', $hash);
      sha1_hex('blob ' . length($bytes) . "\0" . $bytes) eq $hash or refuse();
      return $bytes;
    };
    $self eq $blob->('base/bootstrap-root.pl') or refuse();
    for my $module (@modules) {
      exclusive_write("$new/$module", $blob->("base/$module"));
      chmod($module eq 'launch' ? 0755 : 0644, "$new/$module") == 1 or refuse();
    }
    if ($owner) {
      mkdir("$scratch/core", 0700) && mkdir("$scratch/core/domain", 0700) or refuse();
    }
    for my $file (sort keys %domain) {
      my $to = $owner ? "$scratch/core/domain/$file" : "$new/$domain{$file}";
      exclusive_write($to, $blob->("core/domain/$file"));
      if (!$owner) { chmod(0644, $to) == 1 or refuse(); }
    }
    my $manifest = decode_json($blob->('release/manifest.json'));
    my $runtime = $manifest->{node};
    $manifest->{schema} eq 'foliome-release/1' && $runtime->{version} eq '26.13.1' &&
      $runtime->{sha256} =~ /\A[a-f0-9]{64}\z/ or refuse();
    my $version = $runtime->{version};
    my $archive = "$scratch/node.tar.gz";
    if ($download_node) {
      $owner && $work or refuse();
      mkdir("$work/archives", 0700) or refuse();
      command('/usr/bin/curl', '-q', '--proto', '=https', '--max-filesize', '134217728', '--fail', '--silent',
        '--output', "$work/archives/node", "https://nodejs.org/dist/v$version/node-v$version-darwin-arm64.tar.gz");
      chmod(0600, "$work/archives/node") == 1 or refuse();
    }
    exclusive_write($archive, capture(134217728, '/usr/bin/perl', "$new/read-release-file.pl",
      $work, 'archives/node', $owner_uid, '600', '134217728'));
    sha256_file($archive, 134217728) eq $runtime->{sha256} or refuse();
    my $member = "node-v$version-darwin-arm64/bin/node";
    my $contents = capture(4096, '/usr/bin/tar', '-tvzf', $archive, '--', $member);
    $contents =~ /\A-[rwxstST-]{9}\s[^\r\n]* \Q$member\E\n\z/ &&
      $contents !~ / link to / or refuse();
    exclusive_write("$new/node", capture(268435456, '/usr/bin/tar', '-xOzf', $archive, '--', $member));
    signed_node("$new/node");
    exclusive_write("$new/node.sha256", sha256_file("$new/node", 268435456) . "\n");
    chmod(0755, "$new/node", $new) == 2 or refuse();
  }
  sync_directory($new);
  return $new;
}

sub boot {
  my ($sha, $installed, $work, $owner_uid) = @_;
  my $scratch = tempdir('.bootstrap-XXXXXXXX', DIR => $root, CLEANUP => 1);
  info($scratch, 0700, 1);
  my $new = assemble($scratch, $sha, file_bytes($0, 131072), 0, $work, $owner_uid, 0);
  if ($installed) {
    info($base, 0755, 1);
    for my $name (@modules, values(%domain), 'node', 'node.sha256') {
      my $mode = ($name eq 'node' || $name eq 'launch') ? 0755 : $name eq 'node.sha256' ? 0600 : 0644;
      info("$base/$name", $mode, 0);
      sha256_file("$base/$name", 268435456) eq sha256_file("$new/$name", 268435456) or refuse();
    }
  } else {
    rename($new, $base) or refuse();
    sync_directory($root);
  }
  remove_tree($scratch, { safe => 1 });
}

sub root_main {
  my ($sha, $mode, $work) = @ARGV;
  my $initial = @ARGV == 3 && $mode eq '--initial';
  my ($real_group) = split ' ', $(;
  my ($effective_group) = split ' ', $);
  $^O eq 'darwin' && $< == 0 && $> == 0 && $real_group == 0 && $effective_group == 0 &&
    $0 eq "$root/bootstrap-root.pl" && (@ARGV == 1 || $initial) &&
    $sha =~ /\A[a-f0-9]{40}\z/ && !keys(%ENV) or refuse();
  my $owner_uid;
  if ($initial) {
    $work =~ m{\A/private/tmp/foliome-first\.[A-Za-z0-9]{8}\z} or refuse();
    my @console = lstat('/dev/console');
    @console && -c _ && $console[4] >= 501 or refuse();
    $owner_uid = $console[4];
    my $name = getpwuid($owner_uid);
    defined($name) && $name ne 'dev' && $name ne 'executor' or refuse();
    my @work_stat = lstat($work);
    @work_stat && -d _ && $work_stat[4] == $owner_uid && ($work_stat[2] & 07777) == 0700 or refuse();
  }
  umask 0077;
  chdir '/' or refuse();
  opendir(my $fds, '/dev/fd') or exit 1;
  my @descriptors = grep { /\A[0-9]+\z/ && $_ > 2 } readdir($fds);
  closedir($fds) or exit 1;
  POSIX::close($_) for @descriptors;
  open(my $report, '>&', \*STDERR) or exit 1;
  open(STDIN, '<', '/dev/null') or exit 1;
  open(STDOUT, '>', '/dev/null') or exit 1;
  open(STDERR, '>', '/dev/null') or exit 1;

  for my $dir ('/', '/Library', '/Library/Application Support', $root) {
    my @s = lstat($dir);
    @s && -d _ && $s[4] == 0 && ($s[2] & 07022) == 0 or refuse();
    my (undef, @acl) = split /\n/, capture(8192, '/bin/ls', '-lde', $dir);
    !grep { $_ !~ /\A\s*\d+: group:everyone deny delete\z/ } @acl or refuse();
  }
  info($root, 0755, 1);
  info($0, 0644, 0);
  my $lease = "$root/.bootstrap.lock";
  sysopen(my $lock, $lease, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0600) or refuse();
  info($lease, 0600, 0);
  flock($lock, LOCK_EX | LOCK_NB) or refuse();

  if ($initial) {
    info("$root/.initial-approval", 0600, 0);
    file_bytes("$root/.initial-approval", 106) =~ /\A\Q$sha\E [a-f0-9]{64}\n\z/ or refuse();
    if (lstat("$root/installation-release.json")) {
      info("$root/installation-release.json", 0644, 0);
      my $state = decode_json(file_bytes("$root/installation-release.json", 131072));
      $state->{sha} eq $sha && $state->{initialSha} eq $sha or refuse();
    } else { $!{ENOENT} or refuse(); }
  }
  opendir(my $dir, $root) or refuse();
  my @stale = grep { /\A\.bootstrap-[A-Za-z0-9]{8}\z/ } readdir($dir);
  closedir($dir) or refuse();
  for my $stale (@stale) {
    info("$root/$stale", 0700, 1);
    remove_tree("$root/$stale", { safe => 1 });
  }
  my $installed = lstat($base);
  $installed || $!{ENOENT} or refuse();
  if ($initial) {
    boot($sha, $installed, $work, $owner_uid);
  } else {
    $installed or refuse();
  }
  info($base, 0755, 1);
  for my $module (@modules, values(%domain)) {
    info("$base/$module", $module eq 'launch' ? 0755 : 0644, 0);
  }
  info($node, 0755, 0);
  my $digestFile = "$base/node.sha256";
  info($digestFile, 0600, 0);
  open(my $digest, '<', $digestFile) or refuse();
  my $expected = <$digest>;
  $expected =~ /\A([a-f0-9]{64})\n\z/ && $1 eq sha256_file($node, 268435456) or refuse();
  close($digest) or refuse();
  signed_node($node);
  my $pid = fork();
  defined($pid) or refuse();
  if (!$pid) {
    my $session = POSIX::setsid();
    defined($session) && $session > 0 or refuse();
    open(STDERR, '>&', $report) or refuse();
    close($report) or refuse();
    close($lock) or refuse();
    exec('/usr/bin/env', '-i', $node, '--disable-sigusr1', $entry, $sha, ($initial ? ('--initial') : ())) or refuse();
  }
  close($report) or refuse();
  waitpid($pid, 0) == $pid or refuse();
  my $status = $?;
  kill('KILL', -$pid) if $status != 0;
  close($lock) or refuse();
  exit($status == 0 ? 0 : 1);
}

# This first elevated verifier is literal code from the exact SHA approved
# before the password. It obtains the dispatcher independently of the owner.
my $provision = <<'PROVISION';
use strict;
use warnings;
use Digest::SHA qw(sha1_hex sha256_hex);
use JSON::PP ();
use Fcntl qw(:flock O_CREAT O_DIRECTORY O_NOFOLLOW O_NONBLOCK O_RDONLY O_RDWR);
use File::Path qw(remove_tree);
use File::Temp qw(tempdir tempfile);
use IO::Handle ();

sub refuse { die "install-provision: approved release, checks or keys differ\n"; }
my ($sha, $proof, $work, $mode) = @ARGV;
$^O eq 'darwin' && $< == 0 && $> == 0 && @ARGV == 4 && !keys(%ENV) && ($mode eq 'fresh' || $mode eq 'reuse-v1.0.12') &&
  $work =~ m{\A/private/tmp/foliome-first\.[A-Za-z0-9]{8}\z} && $sha =~ /\A[a-f0-9]{40}\z/ && $proof =~ /\A[a-f0-9]{64}\z/ or refuse();
my @console = lstat('/dev/console');
@console && -c _ && $console[4] >= 501 or refuse();
my $name = getpwuid($console[4]);
defined($name) && $name ne 'dev' && $name ne 'executor' or refuse();
my @work_stat = lstat($work);
@work_stat && -d _ && $work_stat[4] == $console[4] && ($work_stat[2] & 07777) == 0700 or refuse();
chdir '/' or refuse();
umask 0077;

sub capture {
  my ($limit, @args) = @_;
  open(my $child, '-|', @args) or refuse();
  binmode($child);
  my $bytes = '';
  while (1) {
    my $n = sysread($child, my $chunk, 16384);
    defined($n) or refuse();
    last unless $n;
    $bytes .= $chunk;
    length($bytes) <= $limit or refuse();
  }
  close($child) or refuse();
  return $bytes;
}

sub acl {
  my ($file, $stock) = @_;
  open(my $ls, '-|', '/bin/ls', '-lde', $file) or refuse();
  <$ls>;
  while (<$ls>) { $stock && /\A\s*\d+: group:everyone deny delete\n\z/ or refuse(); }
  close($ls) or refuse();
}

sub check {
  my ($file, $mode, $directory) = @_;
  my @s = lstat($file);
  @s && ($directory ? -d _ : (-f _ && $s[3] == 1)) &&
    $s[4] == 0 && $s[5] == 0 && ($s[2] & 07777) == $mode or refuse();
  acl($file, 0);
}

my $parent = '/Library/Application Support';
my $root = "$parent/Foliome";
my $entry = "$root/bootstrap-root.pl";
my $approval = "$root/.initial-approval";
for my $dir ('/', '/Library', $parent) {
  my @s = lstat($dir);
  @s && -d _ && $s[4] == 0 && ($s[2] & 07022) == 0 or refuse();
  acl($dir, 1);
}

sub sync_dir {
  my ($name) = @_;
  sysopen(my $dir, $name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or refuse();
  $dir->sync() && close($dir) or refuse();
}

sub absent {
  my ($file) = @_;
  return !lstat($file) && $!{ENOENT};
}

sub protected_bytes {
  my ($file, $limit, $mode) = @_;
  check($file, $mode, 0);
  sysopen(my $fd, $file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or refuse();
  my @s = stat($fd);
  @s && $s[7] > 0 && $s[7] <= $limit or refuse();
  my $data = '';
  while (length($data) <= $limit) {
    my $n = sysread($fd, my $chunk, $limit + 1 - length($data));
    defined($n) or refuse();
    last unless $n;
    $data .= $chunk;
  }
  close($fd) && length($data) == $s[7] or refuse();
  return $data;
}

sub legacy_binding {
  my ($old_sha) = @_;
  my $ds = capture(4096, '/usr/bin/dscl', '.', '-read', '/Users/executor',
    'RecordName', 'GeneratedUID', 'UniqueID', 'PrimaryGroupID', 'NFSHomeDirectory', 'UserShell', 'IsHidden');
  my ($uid) = $ds =~ /^UniqueID: ([1-9][0-9]{2,4})$/m;
  my ($guid) = $ds =~ /^GeneratedUID: ([0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12})$/m;
  defined($uid) && $uid >= 503 && $uid <= 59999 && $uid != $console[4] && defined($guid) &&
    $ds =~ /^RecordName: executor$/m && $ds =~ /^(?:dsAttrTypeNative:)?IsHidden: 1$/m &&
    $ds =~ /^PrimaryGroupID: 20$/m && $ds =~ m{^NFSHomeDirectory: /Users/executor$}m &&
    $ds =~ m{^UserShell: /bin/sh$}m or refuse();
  my @home = lstat('/Users/executor');
  @home && -d _ && $home[4] == $uid && $home[5] == 20 && ($home[2] & 07777) == 0700 or refuse();
  acl('/Users/executor', 1);
  return JSON::PP->new->canonical->encode({
    previousSha => $old_sha, sha => $sha, ownerUid => 0 + $console[4],
    uid => 0 + $uid, guid => $guid,
    home => { dev => sprintf('%s', $home[0]), ino => sprintf('%s', $home[1]) },
  });
}

sub prepare_legacy {
  my $old = 'cb4c05fc027c3e72e64aebe4a77d63d2080dccdb';
  my $backup = "$parent/.foliome-before-v1.0.12";
  my $saved = "$backup/installation";
  my $binding = "$backup/executor-binding.json";
  if (!absent($saved)) {
    check($backup, 0700, 1);
    check($saved, 0755, 1);
    protected_bytes($binding, 1024, 0600) eq legacy_binding($old) or refuse();
    return;
  }

  check($root, 0755, 1);
  check("$root/base", 0755, 1);
  check("$root/.install", 0700, 1);
  my $old_lock = "$root/.bootstrap.lock";
  check($old_lock, 0600, 0);
  sysopen(my $legacy, $old_lock, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or refuse();
  flock($legacy, LOCK_EX | LOCK_NB) or refuse();
  protected_bytes($approval, 106, 0600) =~ /\A\Q$old\E [a-f0-9]{64}\n\z/ or refuse();

  my %digests = (
    'base/activation-state.js' => '33c301dbc0141f1bdda75e5195456e896020fb05cb44cd47b299fe64b2087df9',
    'base/first-install.js' => 'e97f0086a171c62db0d3a8aad7f5b03a5ccb90b7847ad2315f085c2911b6359e',
    'base/installation-release.js' => 'c272084cf6fdbcc88f8308dbbb403b51740dadd7342d623235af577a734f03d1',
    'base/install-owner.js' => '8a8d7367984cc368c00f775e31b6a903543d38cb3f7615ab91fc58e7b7312a21',
    'base/install-platform.js' => '5411559c3b2471143d8bcd1a759fef948b7385768344e03ea6b3a7fb3e34b91f',
    'base/install-production.js' => 'bb9a2834d57536179e601d0f43271256b4a6b8495bbbd76bf0bc3918af44c632',
    'base/install-root.js' => 'c943f64cd5440f4e02c24296390a75f7be7ce9b8b6e9867360b1752ea3509394',
    'base/install-transaction.js' => '3da60daca28a82369956a138417dbb3fa23ffed6d14b00f82afa3d8713b7dce3',
    'base/launch' => '76708934b64c3e0c9071169ad426ad165b391408da917ee696c5679fd1ada12e',
    'base/launcher.js' => '0c31a3f00daa029a3df4a7718bbaffe7e4c0298105d08f952c2ed192881b2fbb',
    'base/publisher-verification.js' => 'e59d170a1e9cb632f68796dfed0c2c06e05c1716da46f8c734f4d8a00c8fee3e',
    'base/read-release-file.pl' => 'c35ad0aa84ba9bbada85168df27947a97b228723eef3a19c1e9aabacf3e44a67',
    'base/release-materialization.js' => 'b2a9bbedd1dc229fc5e0be6d1942572ae225200e7943b2cc52f8449cd7f27739',
    'base/release-observation.js' => '6b67d5ae09b425b5096cc7b5020347495dae317ba902066ea5cdfa22f9b73d0b',
    'base/release-origin.js' => 'dc64724dd2d2d034eeaf3182e448a45409fa6a2b9fecab9f2a4375f94bdfe529',
    'base/release-pipeline.js' => '92079f5029c5846b4503bd02a0a466fafa6af69b175830c427de92cde362dba2',
    'base/system-install-layout.js' => 'd4247b7bdc4b54fc6d8e52e270e374fec2adde7b2462bcd81df8b48f9dd64cf8',
    'bootstrap-root.pl' => 'e0b699f66cc37e2ec186e3d29914a923767f952cc35743ecfdbfbf0b50c969cd',
    'base/release-policy.ts' => 'b84b8d1352d98e6e64d57798e9be410da6c46bb6bdfcc75c2eb069dbb9e065cf',
    'base/installed-config.ts' => 'ebbbebb71ea75c48fe358e60316c83b3f4eecd8be13a777ee7d9529308ea1e8b',
  );
  for my $name (keys %digests) {
    my $mode = $name eq 'base/launch' ? 0755 : 0644;
    sha256_hex(protected_bytes("$root/$name", 1048576, $mode)) eq $digests{$name} or refuse();
  }
  for my $file (
    "$root/installation.json", "$root/installation-release.json", "$root/.update-pending",
    "$root/.install/pending.json", "$root/.install/pending.next",
    "$root/.install/executor-progress.json", "$root/.install/executor-progress.next",
    '/private/etc/pf.anchors/foliome', '/Library/LaunchDaemons/foliome-pf.plist',
  ) {
    absent($file) or refuse();
  }
  for my $kind ('rules', 'Tables') {
    capture(65536, '/sbin/pfctl', '-a', 'com.apple/foliome', '-s', $kind) !~ /\S/ or refuse();
  }

  my $record = legacy_binding($old);
  if (absent($backup)) {
    mkdir($backup, 0700) && chown(0, 0, $backup) == 1 or refuse();
    sync_dir($parent);
  }
  check($backup, 0700, 1);
  if (absent($binding)) {
    my ($fd, $temp) = tempfile('.binding-XXXXXXXX', DIR => $backup, UNLINK => 1);
    print $fd $record or refuse();
    chown(0, 0, $temp) == 1 && chmod(0600, $temp) == 1 && $fd->flush() && $fd->sync() && close($fd) or refuse();
    rename($temp, $binding) or refuse();
    sync_dir($backup);
  }
  protected_bytes($binding, 1024, 0600) eq $record && absent($saved) or refuse();
  rename($root, $saved) or refuse();
  sync_dir($backup);
  sync_dir($parent);
  close($legacy) or refuse();
}

# Use a root-owned object store and stock Git before touching installed files.
my $scratch = tempdir('.foliome-verify-XXXXXXXX', DIR => $parent, CLEANUP => 1);
chown(0, 0, $scratch) == 1 or refuse();
check($scratch, 0700, 1);
my $bytes;
{
  local %ENV = (PATH => '/usr/bin:/bin', HOME => '/dev/null', LC_ALL => 'C',
    GIT_CONFIG_NOSYSTEM => '1', GIT_CONFIG_GLOBAL => '/dev/null',
    GIT_TERMINAL_PROMPT => '0', GIT_ALLOW_PROTOCOL => 'https');
  local $SIG{ALRM} = sub { refuse(); };
  alarm 120;
  my @git = ('/usr/bin/git', '--no-optional-locks', '--no-replace-objects', '-C', $scratch,
    '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always', '-c', 'credential.helper=',
    '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', '-c', 'http.proxy=',
    '-c', 'fetch.fsckObjects=true');
  system(@git, 'init', '--quiet', '--bare', '--template=', '--object-format=sha1') == 0 or refuse();
  my $local_budget = alarm(0);
  $local_budget > 0 or refuse();
  system(@git, 'fetch', '--quiet', '--no-tags', '--depth=1', '--no-recurse-submodules',
    '--no-auto-maintenance', '--no-write-fetch-head', '--',
    'https://github.com/daniilmann/foliome.git', $sha) == 0 or refuse();
  alarm $local_budget;
  my $commit = capture(1048576, @git, 'cat-file', 'commit', $sha);
  sha1_hex('commit ' . length($commit) . "\0" . $commit) eq $sha or refuse();
  system(@git, 'fsck', '--strict', '--no-reflogs', '--no-dangling', $sha) == 0 or refuse();
  my $record = capture(4096, @git, 'ls-tree', '--full-tree', '-r', '-z', $sha, '--', 'base/bootstrap-root.pl');
  $record =~ /\A100644 blob ([a-f0-9]{40})\tbase\/bootstrap-root\.pl\0\z/ or refuse();
  my $blob = $1;
  $bytes = capture(131072, @git, 'cat-file', 'blob', $blob);
  sha1_hex('blob ' . length($bytes) . "\0" . $bytes) eq $blob or refuse();
  alarm 0;
}
remove_tree($scratch, { safe => 1 });
!lstat($scratch) && $!{ENOENT} or refuse();

my $provision_lock = "$parent/.foliome-provision.lock";
sysopen(my $shared, $provision_lock, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0600) or refuse();
check($provision_lock, 0600, 0);
flock($shared, LOCK_EX | LOCK_NB) or refuse();
if ($mode eq 'reuse-v1.0.12') {
  prepare_legacy();
} elsif (!absent("$parent/.foliome-before-v1.0.12/executor-binding.json")) {
  absent("$root/installation-release.json") and refuse();
}

if (!lstat($root)) {
  $!{ENOENT} or refuse();
  umask 0022;
  mkdir($root, 0755) || $!{EEXIST} or refuse();
  umask 0077;
}
# Darwin can inherit the parent's group on mkdir. Finish provisioning an
# empty root-owned directory after a crash between mkdir and chown.
my @parent_state = lstat($parent);
my @root_state = lstat($root);
if (@root_state && -d _ && $root_state[4] == 0 && $root_state[5] != 0 &&
    $root_state[5] == $parent_state[5] && ($root_state[2] & 07777) == 0755) {
  acl($root, 0);
  opendir(my $empty, $root) or refuse();
  my @entries = grep { $_ ne '.' && $_ ne '..' } readdir($empty);
  closedir($empty) && !@entries or refuse();
  chown(0, 0, $root) == 1 or refuse();
}
check($root, 0755, 1);
sysopen(my $parent_fd, $parent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or refuse();
$parent_fd->sync() && close($parent_fd) or refuse();
my $lockfile = "$root/.provision.lock";
sysopen(my $lock, $lockfile, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0600) or refuse();
check($lockfile, 0600, 0);
flock($lock, LOCK_EX | LOCK_NB) or refuse();

sub matches {
  my ($file, $mode, $expected) = @_;
  return 0 if !lstat($file) && $!{ENOENT};
  check($file, $mode, 0);
  sysopen(my $in, $file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or refuse();
  my @s = stat($in);
  @s && $s[7] == length($expected) or refuse();
  binmode($in);
  local $/;
  my $actual = <$in>;
  close($in) && $actual eq $expected or refuse();
  return 1;
}

sub publish {
  my ($file, $mode, $contents) = @_;
  my ($out, $temp) = tempfile('.provision-XXXXXXXX', DIR => $root, UNLINK => 1);
  binmode($out);
  print $out $contents or refuse();
  chmod($mode, $temp) == 1 && $out->flush() && $out->sync() && close($out) or refuse();
  rename($temp, $file) or refuse();
  sysopen(my $dir, $root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or refuse();
  $dir->sync() && close($dir) or refuse();
}

opendir(my $dir, $root) or refuse();
my @stale = grep { /\A\.provision-[A-Za-z0-9]{8}\z/ } readdir($dir);
closedir($dir) or refuse();
for my $name (@stale) {
  my $file = "$root/$name";
  my @s = lstat($file);
  @s && -f _ && $s[3] == 1 && $s[4] == 0 && $s[5] == 0 &&
    (($s[2] & 07777) == 0600 || ($s[2] & 07777) == 0644) or refuse();
  unlink($file) or refuse();
}
my $exists = matches($entry, 0644, $bytes);
my $stamp = "$sha $proof\n";
if (!matches($approval, 0600, $stamp)) {
  for my $name ('base', '.install', 'installation-release.json', 'installation.json') {
    !lstat("$root/$name") && $!{ENOENT} or refuse();
  }
  publish($approval, 0600, $stamp);
}
publish($entry, 0644, $bytes) unless $exists;
close($lock) && close($shared) or refuse();
exec('/usr/bin/perl', $entry, $sha, '--initial', $work) or refuse();
PROVISION

sub owner_main {
  my ($flag, $sha, $input, $work, $mode) = @ARGV;
  $mode //= 'fresh';
  $^O eq 'darwin' && (@ARGV == 4 || @ARGV == 5) &&
    ($mode eq 'fresh' || $mode eq 'reuse-v1.0.12') && $flag eq '--owner' && $< >= 501 && $< == $> &&
    $sha =~ /\A[a-f0-9]{40}\z/ && $work =~ m{\A/private/tmp/foliome-first\.[A-Za-z0-9]{8}\z} &&
    $0 eq "$work/bootstrap-root.pl" or refuse();
  my @s = lstat($work);
  @s && -d _ && $s[4] == $< && ($s[2] & 07777) == 0700 or refuse();
  my @console = lstat('/dev/console');
  @console && -c _ && $console[4] == $< or refuse();
  umask 0077;
  chdir '/' or refuse();
  my $provided = lstat("$work/archives");
  $provided || $!{ENOENT} or refuse();
  my $self = file_bytes($0, 131072);
  my $scratch = tempdir('loader-XXXXXXXX', DIR => $work, CLEANUP => 1);
  my $runtime = assemble($scratch, $sha, $self, 1, $work, $<, !$provided);
  my @owner = ('/usr/bin/env', '-i', "$runtime/node", '--disable-sigusr1', "$runtime/first-install.js");
  my $proof = capture(65, @owner, 'stage', $sha, $input, $work, ($provided ? 'provided' : 'download'));
  $proof =~ /\A([a-f0-9]{64})\n\z/ or refuse();
  $proof = $1;
  command('/usr/bin/sudo', '--', '/usr/bin/env', '-i',
    '/usr/bin/perl', '-e', $provision, '--', $sha, $proof, $work, $mode);
  command(@owner, 'finish', $sha, $input);
  print "Foliome is ready.\n";
}

if ($< == 0) { root_main(); }
else { owner_main(); }
