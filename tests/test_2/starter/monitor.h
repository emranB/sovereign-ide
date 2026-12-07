#ifndef MONITOR_H
#define MONITOR_H
#include <stdint.h>

typedef enum { NORMAL, ALARM, FAULT } mode;
typedef struct {
    int limit;
    mode state;
    uint32_t entered;
    unsigned hot, cool, invalid;
} monitor;
void monitor_init(monitor *m, int limit);
void monitor_reset(monitor *m);
mode monitor_sample(monitor *m, int temperature, uint32_t now);
#endif
