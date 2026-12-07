#include <assert.h>
#include <limits.h>
#include <stdint.h>
#include "monitor.h"

int main(void) {
    monitor m;
    monitor_init(&m, 70);
    assert(monitor_sample(&m, 70, UINT32_MAX - 500u) == NORMAL);
    assert(monitor_sample(&m, 69, UINT32_MAX - 450u) == NORMAL);
    assert(monitor_sample(&m, 70, UINT32_MAX - 410u) == NORMAL);
    assert(monitor_sample(&m, 125, UINT32_MAX - 400u) == ALARM);
    assert(monitor_sample(&m, 65, 100) == ALARM);
    assert(monitor_sample(&m, 65, 200) == ALARM);
    assert(monitor_sample(&m, 69, 999) == ALARM);
    assert(monitor_sample(&m, 65, 1000) == ALARM);
    assert(monitor_sample(&m, 65, 1001) == NORMAL);
    assert(monitor_sample(&m, -41, 1002) == NORMAL);
    assert(monitor_sample(&m, -40, 1003) == NORMAL);
    assert(monitor_sample(&m, 126, 1004) == NORMAL);
    assert(monitor_sample(&m, INT_MIN, 1005) == FAULT);
    assert(monitor_sample(&m, 72, 1006) == FAULT);
    monitor_reset(&m);
    assert(m.limit == 70 && m.state == NORMAL);
    monitor_init(&m, INT_MIN);
    assert(monitor_sample(&m, 70, 0) == NORMAL);
    assert(monitor_sample(&m, 70, 1) == ALARM);
    assert(monitor_sample(&m, -40, 1001) == ALARM);
    assert(monitor_sample(&m, -40, 1002) == ALARM);
    return 0;
}
