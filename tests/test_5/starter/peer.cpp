#include "deps/zmq.h"
#include "transport.hpp"
#include <cstdio>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <utility>

static void check(int status, const char *operation) {
  if (status < 0)
    throw std::runtime_error(std::string(operation) + ": " +
                             zmq_strerror(zmq_errno()));
}

void send_frame(void *socket, const std::string &data, bool more) {
  check(zmq_send(socket, data.data(), data.size(), more ? ZMQ_SNDMORE : 0),
        "send frame");
}

Frame receive_frame(void *socket) {
  zmq_msg_t part;
  check(zmq_msg_init(&part), "initialize frame");
  if (zmq_msg_recv(&part, socket, 0) < 0) {
    int error = zmq_errno();
    zmq_msg_close(&part);
    throw std::runtime_error(std::string("receive frame: ") +
                             zmq_strerror(error));
  }
  Frame result{std::string(static_cast<const char *>(zmq_msg_data(&part)),
                           zmq_msg_size(&part)),
               zmq_msg_more(&part) != 0};
  zmq_msg_close(&part);
  return result;
}

int main(int argc, char **argv) {
  if (argc != 8)
    return 2;
  const std::string role = argv[1], directory = argv[2], topic = argv[4];
  const std::string endpoint = "tcp://127.0.0.1:" + std::string(argv[3]);
  const unsigned count = static_cast<unsigned>(std::stoul(argv[5]));
  void *context = zmq_ctx_new();
  void *socket =
      context ? zmq_socket(context, role == "publisher" ? ZMQ_XPUB : ZMQ_SUB)
              : nullptr;
  int status = 1;
  try {
    if (!socket)
      throw std::runtime_error("Could not create ZeroMQ socket");
    const int timeout = 6500, linger = 1200;
    check(zmq_setsockopt(socket, ZMQ_RCVTIMEO, &timeout, sizeof(timeout)),
          "receive timeout");
    check(zmq_setsockopt(socket, ZMQ_SNDTIMEO, &timeout, sizeof(timeout)),
          "send timeout");
    check(zmq_setsockopt(socket, ZMQ_LINGER, &linger, sizeof(linger)),
          "linger");
    if (role == "publisher") {
      check(zmq_bind(socket, endpoint.c_str()), "bind loopback publisher");
      std::ofstream(directory + "/publisher.ready") << endpoint << '\n';
      // XPUB acknowledges subscription delivery before the one-shot batch is
      // sent.
      const std::string ready = std::string(1, '\1') + topic;
      while (receive_frame(socket).data != ready) {
      }
      std::ifstream input(directory + "/feed.tsv");
      std::vector<Message> records;
      for (std::string line; std::getline(input, line);) {
        auto split = line.find('\t');
        if (split == std::string::npos)
          throw std::runtime_error("Invalid feed record");
        records.push_back({line.substr(0, split), line.substr(split + 1)});
      }
      publish(socket, records);
    } else if (role == "subscriber") {
      check(zmq_setsockopt(socket, ZMQ_SUBSCRIBE, topic.data(), topic.size()),
            "subscribe");
      check(zmq_connect(socket, endpoint.c_str()),
            "connect loopback subscriber");
      std::ofstream(directory + "/subscriber.ready") << endpoint << '\n';
      std::ofstream output(directory + "/received.tsv");
      output.exceptions(std::ios::badbit | std::ios::failbit);
      subscribe(socket, topic, count, output);
    } else
      throw std::runtime_error("Unknown role");
    status = 0;
  } catch (const std::exception &error) {
    std::cerr << role << ": " << error.what() << '\n';
  }
  if (socket)
    zmq_close(socket);
  if (context)
    zmq_ctx_term(context);
  const std::string target = directory + "/" + role + ".status";
  std::ofstream(target + ".tmp") << status << '\n';
  if (std::rename((target + ".tmp").c_str(), target.c_str()) != 0)
    return 1;
  return status;
}
