// An independent ZeroMQ peer for interoperability checks.
#include "zmq.h"
#include <iostream>
#include <stdexcept>
#include <string>

static void ok(int rc) {
  if (rc < 0)
    throw std::runtime_error(zmq_strerror(zmq_errno()));
}
static std::string receive(void *s, bool expected_more) {
  zmq_msg_t msg;
  ok(zmq_msg_init(&msg));
  ok(zmq_msg_recv(&msg, s, 0));
  std::string text(static_cast<const char *>(zmq_msg_data(&msg)),
                   zmq_msg_size(&msg));
  bool more = zmq_msg_more(&msg) != 0;
  zmq_msg_close(&msg);
  if (more != expected_more)
    throw std::runtime_error("Wrong frame boundary on the wire");
  return text;
}
int main(int argc, char **argv) {
  if (argc != 5)
    return 2;
  bool publish = std::string(argv[1]) == "publisher";
  std::string endpoint = "tcp://127.0.0.1:" + std::string(argv[2]),
              topic = argv[3];
  void *ctx = zmq_ctx_new(), *s = zmq_socket(ctx, publish ? ZMQ_XPUB : ZMQ_SUB);
  int rc = 1;
  try {
    int timeout = 5000, linger = 1200;
    ok(zmq_setsockopt(s, ZMQ_RCVTIMEO, &timeout, sizeof timeout));
    ok(zmq_setsockopt(s, ZMQ_LINGER, &linger, sizeof linger));
    if (publish) {
      ok(zmq_bind(s, endpoint.c_str()));
      while (receive(s, false) != std::string(1, '\1') + topic) {
      }
      if (std::string(argv[4]) == "short") {
        ok(zmq_send(s, topic.data(), topic.size(), 0));
      } else if (std::string(argv[4]) == "extra") {
        ok(zmq_send(s, topic.data(), topic.size(), ZMQ_SNDMORE));
        ok(zmq_send(s, "unexpected", 10, ZMQ_SNDMORE));
        ok(zmq_send(s, "part", 4, 0));
      }
      for (std::string line; std::getline(std::cin, line);) {
        auto cut = line.find('\t');
        if (cut == std::string::npos)
          throw std::runtime_error("Bad peer fixture");
        ok(zmq_send(s, line.data(), cut, ZMQ_SNDMORE));
        ok(zmq_send(s, line.data() + cut + 1, line.size() - cut - 1, 0));
      }
    } else {
      ok(zmq_setsockopt(s, ZMQ_SUBSCRIBE, topic.data(), topic.size()));
      ok(zmq_connect(s, endpoint.c_str()));
      for (int n = std::stoi(argv[4]); n > 0; --n) {
        std::string channel = receive(s, true), value = receive(s, false);
        std::cout << channel << '\t' << value << '\n';
      }
    }
    rc = 0;
  } catch (const std::exception &failure) {
    std::cerr << failure.what() << '\n';
  }
  zmq_close(s);
  zmq_ctx_term(ctx);
  return rc;
}
