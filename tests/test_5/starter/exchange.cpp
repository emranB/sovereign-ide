#include "transport.hpp"
#include <ostream>
#include <stdexcept>

void publish([[maybe_unused]] void *socket,
             [[maybe_unused]] const std::vector<Message> &messages) {
  throw std::runtime_error("Implement publish in exchange.cpp");
}

void subscribe([[maybe_unused]] void *socket,
               [[maybe_unused]] const std::string &topic,
               [[maybe_unused]] unsigned count,
               [[maybe_unused]] std::ostream &out) {
  throw std::runtime_error("Implement subscribe in exchange.cpp");
}
