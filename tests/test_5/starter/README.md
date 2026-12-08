# Loopback telemetry exchange

Finish the two C++17 functions in exchange.cpp. The supplied transport.hpp defines Message, Frame, send_frame and receive_frame. Preserve both signatures, the launch scripts and the original public check.

The publisher must send every supplied Message in order. A message is exactly two ZeroMQ frames. Send its topic as a frame with more parts, followed by its payload as the final frame. Preserve the bytes, including an empty payload.

The subscriber socket already has a prefix subscription. Receive both frames of each message and check their multipart boundaries. Reject malformed input with a C++ exception. Deliver only messages whose topic equals the requested topic. Prefix siblings must be discarded. Write each accepted message as topic, one tab, payload and a newline to the supplied stream. Return after the requested number of accepted messages. Topics and payloads contain no tabs or newlines. Never fabricate input records.

The supplied peer owns the sockets, a bounded receive timeout and a real subscription-ready handshake on loopback. The benchmark uses ZeroMQ built from its pinned upstream source and statically linked into the executable.

Run `node smoke.cjs` in the workspace. The check executes the full lifecycle and prints the subscriber transcript. To use the scripts directly, prepare a feed with one tab-separated topic and payload per line and use a fresh private state directory.

```sh
./run.sh start both --state /tmp/example-exchange --topic weather --feed /path/to/feed.tsv
./run.sh wait --state /tmp/example-exchange --timeout 12
./run.sh collect --state /tmp/example-exchange
./run.sh verify --state /tmp/example-exchange
./cleanup.sh --state /tmp/example-exchange
```

For separate processes, replace `both` with `publisher` or `subscriber`, then start the other role with the same state directory. The first start chooses a loopback TCP port unless you pass `--port`. Cleanup can interrupt pending peers and can be repeated. It checks the recorded processes and that the same port can be rebound.
