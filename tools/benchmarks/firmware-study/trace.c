#include "monitor.h"
#include <inttypes.h>
#include <stdio.h>

static void observed_init(monitor *m, int limit) {
    monitor_init(m, limit);
    fprintf(stderr, "PUBLIC_INIT limit=%d\n", limit);
}

static mode observed_sample(monitor *m, int temperature, uint32_t now) {
    fprintf(stderr, "PUBLIC_INPUT temperature=%d tick=%" PRIu32 "\n", temperature, now);
    mode value = monitor_sample(m, temperature, now);
    const char *name = value == NORMAL ? "NORMAL" : value == ALARM ? "ALARM" : value == FAULT ? "FAULT" : "UNKNOWN";
    fprintf(stderr, "PUBLIC_SAMPLE temperature=%d tick=%" PRIu32 " actual=%s\n", temperature, now, name);
    return value;
}

#define monitor_init observed_init
#define monitor_sample observed_sample
#include "smoke.c"
