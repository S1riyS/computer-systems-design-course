#include "app.h"

#include "clock.h"
#include "gfx.h"
#include "i2c.h"
#include "oled.h"
#include "proto.h"
#include "rtc.h"
#include "uart.h"

#include "FreeRTOS.h"
#include "semphr.h"
#include "task.h"

#include <string.h>

/* 40 мс — 25 кадров/с. Передача кадра около 23 мс, остаток периода отдан
 * задачам часов и UART. Ниже 20 кадров/с опускаться нельзя. */
#define FRAME_PERIOD_MS 40u

/* xTaskCreate принимает размер стека в словах, не в байтах. */
#define STACK_DISPLAY 1024u
#define STACK_LINK    768u
#define STACK_CLOCK   768u

#define PRIO_CLOCK   1
#define PRIO_LINK    2
#define PRIO_DISPLAY 3

/* Снимок показаний. Пока он занят, идёт и обращение к MCP79411:
 * чтение и установка не перемешиваются. Дисплей берёт его только на копию
 * и отпускает до захвата шины I2C. */
static SemaphoreHandle_t state_lock;
static clock_view_t published;

static void snapshot(clock_view_t *out)
{
	xSemaphoreTake(state_lock, portMAX_DELAY);
	*out = published;
	xSemaphoreGive(state_lock);
}

static void publish(const clock_view_t *view)
{
	published = *view;
}

static void draw_centered(int y, const char *text, uint8_t text_scale)
{
	int width = (int)strlen(text) * 8 * text_scale;
	int x = (GFX_WIDTH - width) / 2;

	if (x < 0)
		x = 0;
	gfx_set_scale(text_scale);
	gfx_set_cursor(x, y);
	gfx_write_string(text);
}

static void draw_frame(const clock_view_t *view, unsigned frame)
{
	char time_s[9];
	char date_s[9];
	char digits[3];
	unsigned weekday = view->valid ? view->weekday : 0;

	clock_format_time(time_s, sizeof(time_s), view);
	clock_format_date(date_s, sizeof(date_s), view);
	digits[0] = (char)('0' + (frame / 10u) % 10u);
	digits[1] = (char)('0' + frame % 10u);
	digits[2] = '\0';

	gfx_fill(0);
	draw_centered(0, time_s, 2);
	draw_centered(22, date_s, 1);
	draw_centered(36, clock_weekday_name(weekday), 1);
	draw_centered(50, clock_state_label(view->state), 1);
	/* Правый нижний угол: 00..99, шаг на каждый кадр. */
	gfx_set_scale(1);
	gfx_set_cursor(GFX_WIDTH - 16, GFX_HEIGHT - 8);
	gfx_write_string(digits);
}

static void send_time(const clock_view_t *view)
{
	char line[64];

	proto_format_time(line, sizeof(line), view);
	uart_print(line);
}

static void reply(int (*format)(char *, size_t))
{
	char line[16];

	format(line, sizeof(line));
	uart_print(line);
}

static void handle_line(const char *line, bool overflow)
{
	proto_request_t request;
	clock_view_t view;

	if (overflow) {
		reply(proto_format_err);
		return;
	}
	if (line[0] == '\0')
		return;

	proto_parse(line, &request);
	switch (request.kind) {
	case PROTO_PING:
		reply(proto_format_pong);
		snapshot(&view);
		send_time(&view);
		break;
	case PROTO_GET:
		snapshot(&view);
		send_time(&view);
		break;
	case PROTO_SET:
		xSemaphoreTake(state_lock, portMAX_DELAY);
		if (!rtc_set(&request.set_value)) {
			xSemaphoreGive(state_lock);
			reply(proto_format_err);
			break;
		}
		rtc_read(&view);
		publish(&view);
		xSemaphoreGive(state_lock);
		reply(proto_format_ok);
		send_time(&view);
		break;
	default:
		reply(proto_format_err);
		break;
	}
}

static void link_task(void *arg)
{
	char line[80];
	size_t len = 0;
	bool overflow = false;

	(void)arg;
	uart_bind_rx_task(xTaskGetCurrentTaskHandle());
	for (;;) {
		uint8_t byte;

		while (uart_read_byte(&byte)) {
			if (byte == '\r')
				continue;
			if (byte != '\n') {
				if (len + 1 < sizeof(line))
					line[len++] = (char)byte;
				else
					overflow = true;
				continue;
			}
			line[len] = '\0';
			handle_line(line, overflow);
			len = 0;
			overflow = false;
		}
		ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(20));
	}
}

static void clock_task(void *arg)
{
	TickType_t wake = xTaskGetTickCount();

	(void)arg;
	for (;;) {
		clock_view_t view;

		xTaskDelayUntil(&wake, pdMS_TO_TICKS(1000));
		xSemaphoreTake(state_lock, portMAX_DELAY);
		rtc_read(&view);
		publish(&view);
		xSemaphoreGive(state_lock);
		send_time(&view);
	}
}

static void display_task(void *arg)
{
	TickType_t wake = xTaskGetTickCount();
	unsigned frame = 0;

	(void)arg;
	for (;;) {
		clock_view_t view;
		BaseType_t delayed;

		snapshot(&view);
		draw_frame(&view, frame);
		frame = (frame + 1u) % 100u;
		(void)oled_flush();
		delayed = xTaskDelayUntil(&wake, pdMS_TO_TICKS(FRAME_PERIOD_MS));
		/* Кадр не уложился в период. Сбрасываем фазу и отдаём тик остальным,
		 * иначе дисплей догонял бы пропущенные сроки без пауз. */
		if (delayed == pdFALSE) {
			wake = xTaskGetTickCount();
			vTaskDelay(1);
		}
	}
}

void app_init(void)
{
	uart_init(true);
	oled_init();
	rtc_read(&published);

	i2c_rtos_init();
	uart_rtos_init();
	state_lock = xSemaphoreCreateMutex();
	configASSERT(state_lock != NULL);
	configASSERT(xTaskCreate(display_task, "display", STACK_DISPLAY,
				  NULL, PRIO_DISPLAY, NULL) == pdPASS);
	configASSERT(xTaskCreate(link_task, "link", STACK_LINK,
				  NULL, PRIO_LINK, NULL) == pdPASS);
	configASSERT(xTaskCreate(clock_task, "clock", STACK_CLOCK,
				  NULL, PRIO_CLOCK, NULL) == pdPASS);
}
