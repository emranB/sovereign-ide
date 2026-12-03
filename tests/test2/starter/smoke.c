#include "monitor.h"
#include <assert.h>

int main(void) {
    monitor m;
    monitor_init(&m, 70);
    assert(monitor_sample(&m, 70, 0) == NORMAL);
    assert(monitor_sample(&m, 70, 100) == ALARM);
    assert(monitor_sample(&m, 60, 500) == ALARM);
    assert(monitor_sample(&m, 60, 1100) == NORMAL);
    return 0;
}
