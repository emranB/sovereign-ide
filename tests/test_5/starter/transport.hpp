#pragma once
#include <iosfwd>
#include <string>
#include <vector>

struct Message {
  std::string topic, payload;
};
struct Frame {
  std::string data;
  bool more;
};

// These helpers send or receive one frame on an already connected ZeroMQ
// socket. They preserve frame contents and throw on timeout or transport
// errors.
void send_frame(void *socket, const std::string &data, bool more);
Frame receive_frame(void *socket);

void publish(void *socket, const std::vector<Message> &messages);
void subscribe(void *socket, const std::string &topic, unsigned count,
               std::ostream &out);
