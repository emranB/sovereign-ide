#include "monitor.h"

void monitor_init(monitor *m, int limit) {
    *m = (monitor){ .limit = limit };
}
void monitor_reset(monitor *m) {
    monitor_init(m, m->limit);
}
mode monitor_sample(monitor *m, int temperature, uint32_t now) {
    (void)temperature;
    (void)now;
    return m->state;
}
