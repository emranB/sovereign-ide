#include "monitor.h"
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>

#define CHECK(condition) \
    do { \
        if (!(condition)) { \
            fprintf(stderr, "Check failed at %s:%d: %s\n", __FILE__, __LINE__, #condition); \
            return EXIT_FAILURE; \
        } \
    } while (0)

int main(void) {
    monitor m;
    monitor_init(&m, 70);
    CHECK(monitor_sample(&m, 70, 0) == NORMAL);
    CHECK(monitor_sample(&m, 70, 100) == ALARM);
    CHECK(monitor_sample(&m, 60, 500) == ALARM);
    CHECK(monitor_sample(&m, 60, 1100) == NORMAL);
    monitor_init(&m, 70);
    CHECK(monitor_sample(&m, 85, UINT32_MAX - 99u) == NORMAL);
    CHECK(monitor_sample(&m, 66, UINT32_MAX - 98u) == NORMAL);
    CHECK(monitor_sample(&m, 86, UINT32_MAX - 97u) == NORMAL);
    CHECK(monitor_sample(&m, 87, UINT32_MAX - 96u) == ALARM);
    CHECK(monitor_sample(&m, 64, 400u) == ALARM);
    CHECK(monitor_sample(&m, 63, 800u) == ALARM);
    CHECK(monitor_sample(&m, 68, 1000u) == ALARM);
    CHECK(monitor_sample(&m, 62, 1001u) == ALARM);
    CHECK(monitor_sample(&m, 61, 1002u) == NORMAL);

    monitor_init(&m, INT_MIN + 3);
    CHECK(monitor_sample(&m, 50, 10u) == NORMAL);
    CHECK(monitor_sample(&m, 50, 20u) == ALARM);
    CHECK(monitor_sample(&m, -39, 1020u) == ALARM);
    CHECK(monitor_sample(&m, -39, 1030u) == ALARM);
    return 0;
}
