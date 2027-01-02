#!/usr/bin/perl
# An agent's side of the shared tlda tools: passes lines between the agent's
# client and mcp-server/shared-tools.mjs, which explains the frames. It is Perl
# because it stays for as long as the agent does, and takes 6 MB where Node
# takes 40. It runs inside the agent's fence and so does the process it starts
# for calls that need the agent's files.
#
# usage: tools-relay.pl <socket> <node> <index.mjs>
# Without a shared process to answer, it becomes `node index.mjs`, which is the
# complete tools, before it has read anything from the client.
use strict;
use warnings;
use Cwd ();
use Errno qw(EINTR EAGAIN EWOULDBLOCK);
use IO::Select;
use IO::Socket::UNIX;
use POSIX ();

my ($socket_path, $node, $entry) = @ARGV;
my $CONNECT_SECONDS = $ENV{TLDA_TOOLS_CONNECT_SECONDS} || 2;
my $WAIT_SECONDS = 20;    # how long a call waits for a shared process that went away
$SIG{PIPE} = 'IGNORE';
$SIG{CHLD} = 'DEFAULT';

my ($host, %in, %out, $own_pid, $own_in, $own_out);
my (@handshake, %pending, $number, $heard, $lost_at);
$number = 0;

sub complete_process {
    my ($why) = @_;
    print STDERR "[tools-relay] $why; starting the complete tools\n";
    exec { $node } $node, $entry or do { print STDERR "[tools-relay] cannot start $node: $!\n"; exit 1 };
}

sub json_string {
    my ($text) = @_;
    $text =~ s/([\\"])/\\$1/g;
    $text =~ s/([\x00-\x1f])/sprintf('\\u%04x', ord $1)/ge;
    return "\"$text\"";
}

sub hello {
    my $env = join ',', map { json_string($_) . ':' . json_string($ENV{$_}) }
        grep { /^(?:FLEET_|TLDA_|CLAUDE_CONFIG_DIR$|CLAUDE_SESSION$|CLAUDE_CODE_REMOTE$|PWD$|HOME$)/ } sort keys %ENV;
    my $cwd = json_string(Cwd::getcwd() // '/');
    return sprintf 'h{"env":{%s},"cwd":%s,"pid":%d,"ppid":%d,"heard":%s}', $env, $cwd, $$, getppid(), $heard ? 'true' : 'false';
}

sub connect_host {
    my $sock = IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => $socket_path) or return;
    $sock->blocking(0);
    $host = $sock;
    $in{host} = '';
    $out{host} = hello() . "\n";
    return 1;
}

sub queue { my ($to, $line) = @_; $out{$to} .= "$line\n"; }

sub end_own {
    return unless $own_pid;
    close $own_in;
    close $own_out;
    kill 'TERM', $own_pid;
    waitpid $own_pid, 0;
    ($own_pid, $own_in, $own_out) = ();
    $in{own} = $out{own} = '';
}

sub start_own {
    my ($agent) = @_;
    end_own();
    pipe(my $child_in, $own_in) && pipe($own_out, my $child_out) or return queue('host', 'x');
    $own_pid = fork();
    return queue('host', 'x') unless defined $own_pid;
    if (!$own_pid) {
        open STDIN, '<&', $child_in;
        open STDOUT, '>&', $child_out;
        close $_ for $child_in, $child_out, $own_in, $own_out, $host;
        $ENV{TLDA_TOOLS_ROLE} = 'files';
        $ENV{FLEET_ID} = $agent if length $agent;
        $SIG{PIPE} = 'DEFAULT';
        exec { $node } $node, $entry or POSIX::_exit(127);
    }
    close $child_in;
    close $child_out;
    $own_in->blocking(0);
    $in{own} = $out{own} = '';
}

# A frame from the shared process.
sub from_host {
    my ($frame) = @_;
    my ($kind, $rest) = (substr($frame, 0, 1), substr($frame, 1));
    if ($kind eq 'r') {
        my ($id, $line) = split /\t/, $rest, 2;
        delete $pending{$id};
        queue('client', $line);
    }
    elsif ($kind eq 'm') { queue('client', $rest) }
    elsif ($kind eq 'o') { queue('own', $rest) if $own_pid }
    elsif ($kind eq 's') { start_own($rest) }
    elsif ($kind eq 'k') { end_own() }
    elsif ($kind eq 'e') { print STDERR "$rest\n" }
    elsif ($kind eq 'n') { print STDERR "[tools-relay] refused: $rest\n"; exit 1 }
}

sub from_client {
    my ($line) = @_;
    return if $line =~ /^\s*$/;
    # The client's first two lines open the session; a new shared process is told them again.
    push @handshake, $line if @handshake < 2;
    $heard = 1 if $line =~ /"tools\/call"/;
    $number++;
    $pending{$number} = $line if $line =~ /"id"\s*:/;
    queue('host', "c$number\t$line") if $host;
}

# The shared process went away. Calls it had may have been carried out, so they
# are answered and not repeated; questions without effect are asked again.
sub lost_host {
    close $host;
    $host = undef;
    $lost_at = time;
    end_own();
    answer_pending('The shared tlda process ended while this call was running. It may or may not have been carried out: check before you repeat it.');
}

sub answer_pending {
    my ($why) = @_;
    return unless %pending;
    require JSON::PP;
    my $json = JSON::PP->new->allow_nonref;
    for my $id (sort { $a <=> $b } keys %pending) {
        my $request = eval { $json->decode($pending{$id}) } or next;
        next unless ref $request eq 'HASH' && ($request->{method} // '') eq 'tools/call';
        queue('client', sprintf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":%s}],"isError":true}}',
            $json->encode($request->{id}), json_string($why));
        delete $pending{$id};
    }
}

sub reconnect {
    connect_host() or return;
    $lost_at = undef;
    my $opened = $handshake[0] && !grep { $_ eq $handshake[0] } values %pending;
    if ($opened) { queue('host', "i$_") for @handshake }
    queue('host', "c$_\t$pending{$_}") for sort { $a <=> $b } keys %pending;
}

sub take_lines {
    my ($from, $handler) = @_;
    while ((my $end = index $in{$from}, "\n") >= 0) {
        my $line = substr $in{$from}, 0, $end;
        $in{$from} = substr $in{$from}, $end + 1;
        $handler->($line);
    }
}

# --- start: only with a welcome is anything read from the client ---
my $deadline = time + $CONNECT_SECONDS;
until (connect_host()) {
    complete_process("no shared tools at $socket_path ($!)") if time >= $deadline;
    select undef, undef, undef, 0.1;
}
{
    $host->blocking(1);
    syswrite $host, $out{host};
    $out{host} = '';
    my $ready = IO::Select->new($host)->can_read(5 + $CONNECT_SECONDS);
    my $first = '';
    if ($ready) { while (sysread $host, my $byte, 1) { last if $byte eq "\n"; $first .= $byte; last if length $first > 4000 } }
    while ($first =~ /^e/) { $first = ''; while (sysread $host, my $byte, 1) { last if $byte eq "\n"; $first .= $byte } }
    complete_process($first =~ /^n(.*)/ ? "the shared tools refused: $1" : 'the shared tools did not answer') unless $first eq 'w';
    $host->blocking(0);
}
STDIN->blocking(0);
$in{client} = $out{client} = $in{own} = $out{own} = '';

while (1) {
    reconnect() if !$host;
    if (!$host && %pending && time - $lost_at > $WAIT_SECONDS) {
        answer_pending("The shared tlda process is not running, and did not come back within $WAIT_SECONDS seconds. Nothing was done.");
    }
    my $read = IO::Select->new(\*STDIN, grep { defined } $host, $own_out);
    my $write = IO::Select->new();
    $write->add($host) if $host && length $out{host};
    $write->add($own_in) if $own_in && length $out{own};
    $write->add(\*STDOUT) if length $out{client};
    my ($readable, $writable) = IO::Select->select($read, $write, undef, $host ? undef : 0.5);

    for my $handle (@{ $writable || [] }) {
        my $to = $host && $handle == $host ? 'host' : $own_in && $handle == $own_in ? 'own' : $handle == \*STDOUT ? 'client' : next;
        # STDOUT blocks, so it is given no more than a pipe surely takes at once.
        my $written = syswrite $handle, $out{$to}, $to eq 'client' ? 512 : 65536;
        if (defined $written) { substr($out{$to}, 0, $written) = '' }
        elsif ($!{EINTR} || $!{EAGAIN} || $!{EWOULDBLOCK}) { next }
        elsif ($to eq 'client') { end_own(); exit 0 }
        elsif ($to eq 'host') { lost_host() }
        else { end_own(); queue('host', 'x') if $host }
    }
    for my $handle (@{ $readable || [] }) {
        my $from = $host && $handle == $host ? 'host' : $own_out && $handle == $own_out ? 'own' : $handle == \*STDIN ? 'client' : next;
        my $got = sysread $handle, $in{$from}, 65536, length $in{$from};
        next if !defined $got && ($!{EINTR} || $!{EAGAIN} || $!{EWOULDBLOCK});
        if (!$got) {
            if ($from eq 'client') { end_own(); exit 0 }
            if ($from eq 'host') { lost_host() }
            else { end_own(); queue('host', 'x') if $host }
            next;
        }
        if ($from eq 'client') { take_lines('client', \&from_client) }
        elsif ($from eq 'host') { take_lines('host', \&from_host) }
        else { take_lines('own', sub { queue('host', "o$_[0]") if $host }) }
    }
}
