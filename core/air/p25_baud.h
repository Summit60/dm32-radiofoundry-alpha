#ifndef RFOUNDRY_P25_BAUD_H
#define RFOUNDRY_P25_BAUD_H
#include <stdint.h>
#include <stdbool.h>
#define P25_BAUD_COUNT 9u
bool hrc_host_uart_baud_request(uint8_t index);
uint8_t hrc_host_uart_baud_index(void);
uint32_t hrc_host_uart_baud_actual(void);
uint32_t hrc_host_uart_baud_value(uint8_t index);
void hrc_host_uart_baud_keepalive(void);
#endif
