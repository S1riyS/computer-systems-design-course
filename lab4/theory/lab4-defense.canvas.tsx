import {
  Button,
  Callout,
  Card,
  CardBody,
  CardHeader,
  Code,
  CollapsibleSection,
  Divider,
  Grid,
  H1,
  H2,
  H3,
  Pill,
  Row,
  Spacer,
  Stack,
  Stat,
  Table,
  Text,
  Toggle,
  useCanvasState,
  useHostTheme,
} from "cursor/canvas";
import { useEffect, useMemo, useRef } from "react";

type Topic =
  | "map"
  | "tasks"
  | "scheduler"
  | "priority"
  | "sync"
  | "isr"
  | "lab3"
  | "cheat";

type TaskId = "display" | "link" | "clock" | "idle";

type TaskState = "running" | "ready" | "blocked";

interface TaskModel {
  id: TaskId;
  label: string;
  prio: number;
  periodMs: number;
  workMs: number;
  state: TaskState;
  blockedReason: string;
  progressMs: number;
  nextWakeMs: number;
  color: string;
}

interface MutexModel {
  id: "snapshot" | "i2c" | "uartTx";
  label: string;
  owner: TaskId | "isr" | null;
  waiters: TaskId[];
}

interface SimLogLine {
  t: number;
  text: string;
}

const TOPICS: { id: Topic; title: string; hint: string }[] = [
  {
    id: "map",
    title: "Карта",
    hint: "С чего начать объяснение",
  },
  {
    id: "tasks",
    title: "Задачи",
    hint: "display, link, clock",
  },
  {
    id: "scheduler",
    title: "Планировщик",
    hint: "тик, сон, CPU",
  },
  {
    id: "priority",
    title: "Приоритеты",
    hint: "3·2·1 и равные",
  },
  {
    id: "sync",
    title: "Синхронизация",
    hint: "мьютексы и снимок",
  },
  {
    id: "isr",
    title: "USART6",
    hint: "прерывание и link",
  },
  {
    id: "lab3",
    title: "ЛР3 vs ЛР4",
    hint: "цикл и FreeRTOS",
  },
  {
    id: "cheat",
    title: "Шпаргалка",
    hint: "вопросы с защиты",
  },
];

const SCENARIOS: {
  id: string;
  title: string;
  caption: string;
  say: string;
}[] = [
  {
    id: "frame-start",
    title: "Пробуждение display",
    caption: "Каждые 40 мс задача display выходит из сна и рисует кадр.",
    say: "Дисплей самый приоритетный: как только срок наступил, он забирает CPU и готовит кадр со счётчиком 00…99.",
  },
  {
    id: "frame-i2c",
    title: "Передача кадра (~23 мс)",
    caption: "Пока идёт oled_flush, HAL крутит I2C и сам процессор не отдаёт.",
    say: "Вытеснение не спасает шину: внутри HAL_I2C процессор занят. Поэтому нужен мьютекс, чтобы вторая задача даже не зашла в HAL.",
  },
  {
    id: "display-sleep",
    title: "Дисплей спит",
    caption: "Между кадрами display заблокирован в xTaskDelayUntil.",
    say: "Пока дисплей спит, планировщик отдаёт время link и clock. Именно поэтому картинка не замирает на SET или чтении RTC.",
  },
  {
    id: "uart-byte",
    title: "Байт в UART",
    caption: "USART6 кладёт байт в очередь и будит link через notify.",
    say: "Обработчик не задача. Он короткий: положил байт, vTaskNotifyGiveFromISR, вышел. Разбор строки делает задача link.",
  },
  {
    id: "set-i2c",
    title: "SET держит шину",
    caption: "link пишет MCP79411 под мьютексом I2C и снимка.",
    say: "SET сначала берёт мьютекс снимка, потом шину. OK и TIME печатаются уже после отпускания, чтобы UART не держал снимок.",
  },
  {
    id: "inherit",
    title: "Наследование приоритета",
    caption: "display ждёт I2C, которую держит clock.",
    say: "Без наследования низкая clock могла бы долго не отпустить шину. Мьютекс FreeRTOS временно поднимает её до приоритета ждущего display.",
  },
  {
    id: "equal-prio",
    title: "Одинаковый приоритет",
    caption: "Готовые задачи делят CPU по 1 мс на тик.",
    say: "Кадр больше не стартует сразу после пробуждения. Длинный SET отодвигает начало кадра, 20 кадров/с перестают быть гарантированы.",
  },
];

function initialTasks(theme: ReturnType<typeof useHostTheme>): TaskModel[] {
  const seq = theme.chart.sequence;
  return [
    {
      id: "display",
      label: "display",
      prio: 3,
      periodMs: 40,
      workMs: 23,
      state: "blocked",
      blockedReason: "xTaskDelayUntil(40 мс)",
      progressMs: 0,
      nextWakeMs: 40,
      color: seq[0] ?? theme.accent.primary,
    },
    {
      id: "link",
      label: "link",
      prio: 2,
      periodMs: 0,
      workMs: 4,
      state: "blocked",
      blockedReason: "ulTaskNotifyTake",
      progressMs: 0,
      nextWakeMs: 0,
      color: seq[1] ?? theme.text.secondary,
    },
    {
      id: "clock",
      label: "clock",
      prio: 1,
      periodMs: 1000,
      workMs: 6,
      state: "blocked",
      blockedReason: "xTaskDelayUntil(1 с)",
      progressMs: 0,
      nextWakeMs: 1000,
      color: seq[2] ?? theme.text.tertiary,
    },
  ];
}

function initialMutexes(): MutexModel[] {
  return [
    { id: "snapshot", label: "Снимок показаний", owner: null, waiters: [] },
    { id: "i2c", label: "Шина I2C", owner: null, waiters: [] },
    { id: "uartTx", label: "Передача UART", owner: null, waiters: [] },
  ];
}

function statePill(
  state: TaskState,
): "success" | "warning" | "info" | "neutral" {
  if (state === "running") return "success";
  if (state === "ready") return "warning";
  return "neutral";
}

function applyScenario(
  scenarioId: string,
  tasks: TaskModel[],
  mutexes: MutexModel[],
  t: number,
): { tasks: TaskModel[]; mutexes: MutexModel[]; cpu: TaskId | "isr" } {
  const nextTasks = tasks.map((task) => ({
    ...task,
    state: "blocked" as TaskState,
    blockedReason: "ожидание",
    progressMs: 0,
  }));
  const nextMutexes = initialMutexes();
  const mark = (id: TaskId, patch: Partial<TaskModel>) => {
    const idx = nextTasks.findIndex((x) => x.id === id);
    if (idx >= 0) nextTasks[idx] = { ...nextTasks[idx], ...patch };
  };
  const lock = (
    m: MutexModel["id"],
    owner: MutexModel["owner"],
    waiters: TaskId[] = [],
  ) => {
    const row = nextMutexes.find((x) => x.id === m);
    if (row) {
      row.owner = owner;
      row.waiters = waiters;
    }
  };

  switch (scenarioId) {
    case "frame-start":
      mark("display", {
        state: "running",
        blockedReason: "draw_frame + snapshot",
      });
      lock("snapshot", null);
      mark("link", {
        state: "blocked",
        blockedReason: "ulTaskNotifyTake",
      });
      mark("clock", {
        state: "blocked",
        blockedReason: "xTaskDelayUntil(1 с)",
        nextWakeMs: 1000,
      });
      return { tasks: nextTasks, mutexes: nextMutexes, cpu: "display" };

    case "frame-i2c":
      mark("display", {
        state: "running",
        blockedReason: "oled_flush, ~23 мс",
        progressMs: 12,
      });
      lock("i2c", "display");
      mark("link", {
        state: "ready",
        blockedReason: "ждёт CPU",
      });
      mark("clock", { state: "blocked", blockedReason: "сон до 1 с" });
      return { tasks: nextTasks, mutexes: nextMutexes, cpu: "display" };

    case "display-sleep":
      mark("display", {
        state: "blocked",
        blockedReason: "xTaskDelayUntil до t+40",
        nextWakeMs: t + 28,
      });
      mark("link", {
        state: "running",
        blockedReason: "разбор PING/GET/SET",
      });
      lock("uartTx", "link");
      mark("clock", { state: "blocked", blockedReason: "сон" });
      return { tasks: nextTasks, mutexes: nextMutexes, cpu: "link" };

    case "uart-byte":
      mark("display", {
        state: "blocked",
        blockedReason: "сон между кадрами",
      });
      mark("link", {
        state: "ready",
        blockedReason: "проснулась по notify",
      });
      mark("clock", { state: "blocked", blockedReason: "сон" });
      return { tasks: nextTasks, mutexes: nextMutexes, cpu: "isr" };

    case "set-i2c":
      mark("display", {
        state: "ready",
        blockedReason: "ждёт I2C для кадра",
      });
      mark("link", {
        state: "running",
        blockedReason: "rtc_set под снимком",
      });
      lock("snapshot", "link");
      lock("i2c", "link");
      lock("i2c", "link", ["display"]);
      mark("clock", { state: "blocked", blockedReason: "сон" });
      return { tasks: nextTasks, mutexes: nextMutexes, cpu: "link" };

    case "inherit":
      mark("display", {
        state: "blocked",
        blockedReason: "ждёт мьютекс I2C",
      });
      mark("clock", {
        state: "running",
        blockedReason: "rtc_read, приоритет временно 3",
        prio: 3,
      });
      lock("i2c", "clock", ["display"]);
      mark("link", { state: "blocked", blockedReason: "сон на notify" });
      return { tasks: nextTasks, mutexes: nextMutexes, cpu: "clock" };

    case "equal-prio":
      nextTasks.forEach((task) => {
        task.prio = 2;
      });
      mark("display", {
        state: "ready",
        blockedReason: "квант 1 мс, очередь",
      });
      mark("link", {
        state: "running",
        blockedReason: "SET, длинный I2C",
        progressMs: 8,
      });
      lock("i2c", "link", ["display"]);
      mark("clock", { state: "ready", blockedReason: "тоже prio 2" });
      return { tasks: nextTasks, mutexes: nextMutexes, cpu: "link" };

    default:
      return { tasks: nextTasks, mutexes: nextMutexes, cpu: "idle" };
  }
}

function CpuBadge({
  cpu,
  label,
}: {
  cpu: TaskId | "isr" | "idle";
  label: string;
}) {
  const theme = useHostTheme();
  const text =
    cpu === "idle"
      ? "CPU свободен (idle)"
      : cpu === "isr"
        ? "CPU в USART6_IRQHandler"
        : `CPU выполняет ${cpu}`;
  return (
    <div
      style={{
        border: `1px solid ${theme.stroke.secondary}`,
        background: theme.bg.elevated,
        borderRadius: 8,
        padding: "12px 16px",
      }}
    >
      <Row gap={12} align="center">
        <Pill tone="info">{label}</Pill>
        <Text weight="medium">{text}</Text>
      </Row>
    </div>
  );
}

function TaskBoard({
  tasks,
  equalPriority,
}: {
  tasks: TaskModel[];
  equalPriority: boolean;
}) {
  const theme = useHostTheme();
  return (
    <Grid columns={3} gap={12}>
      {tasks.map((task) => (
        <div
          key={task.id}
          style={{
            border: `1px solid ${task.state === "running" ? theme.accent.primary : theme.stroke.secondary}`,
            background:
              task.state === "running"
                ? theme.fill.tertiary
                : theme.bg.elevated,
            borderRadius: 8,
            padding: 12,
            minHeight: 140,
          }}
        >
          <Stack gap={8}>
            <Row gap={8} align="center">
              <span
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 999,
                  background: task.color,
                  display: "inline-block",
                }}
              />
              <Text weight="medium">{task.label}</Text>
              <Spacer />
              <Pill tone={statePill(task.state)}>{task.state}</Pill>
            </Row>
            <Text tone="secondary">
              Приоритет {equalPriority ? "2 (все равны)" : task.prio}
            </Text>
            {task.periodMs > 0 ? (
              <Text tone="secondary">Период {task.periodMs} мс</Text>
            ) : (
              <Text tone="secondary">По событию UART</Text>
            )}
            <Text tone="secondary">{task.blockedReason}</Text>
            {task.progressMs > 0 ? (
              <Text tone="secondary">Работа: {task.progressMs} мс</Text>
            ) : null}
          </Stack>
        </div>
      ))}
    </Grid>
  );
}

function MutexBoard({ mutexes }: { mutexes: MutexModel[] }) {
  const theme = useHostTheme();
  return (
    <Stack gap={8}>
      {mutexes.map((m) => (
        <Row
          key={m.id}
          gap={12}
          align="center"
          style={{
            border: `1px solid ${theme.stroke.tertiary}`,
            borderRadius: 8,
            padding: "8px 12px",
            background: theme.bg.chrome,
          }}
        >
          <Text weight="medium" style={{ minWidth: 160 }}>
            {m.label}
          </Text>
          <Text tone="secondary">
            {m.owner ? `держит: ${m.owner}` : "свободен"}
          </Text>
          {m.waiters.length > 0 ? (
            <Text tone="secondary">ждут: {m.waiters.join(", ")}</Text>
          ) : null}
        </Row>
      ))}
    </Stack>
  );
}

function SchedulerSim() {
  const theme = useHostTheme();
  const [scenario, setScenario] = useCanvasState("scenario", 0);
  const [equalPriority, setEqualPriority] = useCanvasState(
    "equalPriority",
    false,
  );
  const [playing, setPlaying] = useCanvasState("playing", false);
  const [simMs, setSimMs] = useCanvasState("simMs", 0);

  const current = SCENARIOS[scenario] ?? SCENARIOS[0];
  const snapshot = useMemo(() => {
    const base = initialTasks(theme);
    if (equalPriority) base.forEach((t) => (t.prio = 2));
    return applyScenario(current.id, base, initialMutexes(), simMs);
  }, [current.id, equalPriority, simMs, theme]);

  const timer = useRef<number | null>(null);
  useEffect(() => {
    if (!playing) {
      if (timer.current !== null) window.clearInterval(timer.current);
      timer.current = null;
      return;
    }
    timer.current = window.setInterval(() => {
      setSimMs((t) => (t + 1) % 1000);
    }, 35);
    return () => {
      if (timer.current !== null) window.clearInterval(timer.current);
    };
  }, [playing, setSimMs]);

  return (
    <Stack gap={16}>
      <Row gap={8} wrap>
        {SCENARIOS.map((s, i) => (
          <Button
            key={s.id}
            variant={i === scenario ? "primary" : "secondary"}
            onClick={() => {
              setScenario(i);
              setPlaying(false);
            }}
          >
            {i + 1}. {s.title}
          </Button>
        ))}
      </Row>
      <Row gap={16} align="center" wrap>
        <Row gap={8} align="center">
          <Text>Все задачи с приоритетом 2</Text>
          <Toggle checked={equalPriority} onChange={setEqualPriority} />
        </Row>
        <Button
          variant={playing ? "secondary" : "primary"}
          onClick={() => setPlaying(!playing)}
        >
          {playing ? "Пауза тика" : "Тик 1 мс (демо)"}
        </Button>
        <Text tone="secondary">Время модели: {simMs} мс</Text>
      </Row>
      <CpuBadge cpu={snapshot.cpu} label={current.title} />
      <TaskBoard tasks={snapshot.tasks} equalPriority={!!equalPriority} />
      <H3>Мьютексы в этом моменте</H3>
      <MutexBoard mutexes={snapshot.mutexes} />
      <Callout tone="info">{current.caption}</Callout>
      <Card variant="borderless">
        <CardHeader>
          <Text weight="medium">Что сказать на защите</Text>
        </CardHeader>
        <CardBody>
          <Text>{current.say}</Text>
        </CardBody>
      </Card>
    </Stack>
  );
}

function TopicNav({
  active,
  onChange,
}: {
  active: Topic;
  onChange: (t: Topic) => void;
}) {
  return (
    <Row gap={8} wrap>
      {TOPICS.map((topic) => (
        <Button
          key={topic.id}
          variant={active === topic.id ? "primary" : "ghost"}
          onClick={() => onChange(topic.id)}
        >
          {topic.title}
        </Button>
      ))}
    </Row>
  );
}

function MapView() {
  return (
    <Stack gap={16}>
      <Text>
        Идите сверху вниз: зачем ОС, какие три задачи, как тик переключает
        CPU, зачем приоритеты 3·2·1, чем защищены общие данные, где
        прерывание USART6, чем это не третья лаборатория.
      </Text>
      <Grid columns={2} gap={12}>
        <Stat label="Задач планировщика" value="3" tone="info" />
        <Stat label="Обработчик (не задача)" value="USART6" tone="info" />
        <Stat label="Кадр display" value="40 мс" tone="success" />
        <Stat label="Куча FreeRTOS" value="32 КБ" tone="warning" />
      </Grid>
      <Callout tone="info">
        На защите чаще всего спрашивают: список задач, одну задачу подробно,
        приоритеты и последствия одинакового приоритета, механизмы синхронизации,
        отличие от лабораторной №3.
      </Callout>
    </Stack>
  );
}

function TasksView() {
  return (
    <Stack gap={16}>
      <Table
        headers={["Задача", "Приоритет", "Период", "Делает"]}
        rows={[
          ["display", "3", "40 мс", "кадр OLED + счётчик 00…99"],
          ["link", "2", "UART", "PING / GET / SET"],
          ["clock", "1", "1 с", "чтение MCP79411 + TIME"],
          ["idle", "0", "—", "когда все спят"],
        ]}
      />
      <Card>
        <CardHeader>
          <Text weight="medium">display_task — главный для демонстрации</Text>
        </CardHeader>
        <CardBody>
          <Code>{`snapshot(&view);
draw_frame(&view, frame);   // счётчик 00..99
oled_flush();               // ~23 мс I2C
xTaskDelayUntil(&wake, 40); // сон до следующего кадра`}</Code>
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <Text weight="medium">clock_task — снимок и UART разведены</Text>
        </CardHeader>
        <CardBody>
          <Code>{`xSemaphoreTake(state_lock, ...);
rtc_read(&view);
publish(&view);
xSemaphoreGive(state_lock);
send_time(&view);           // UART уже без снимка`}</Code>
        </CardBody>
      </Card>
    </Stack>
  );
}

function PriorityView() {
  const theme = useHostTheme();
  const [mode, setMode] = useCanvasState<"ours" | "equal">("prioMode", "ours");

  const rows =
    mode === "ours"
      ? [
          [
            "display проснулся",
            "сразу на CPU",
            "кадр не ждёт SET и clock",
          ],
          ["link готов", "после display", "ответ человеку важнее редкого clock"],
          ["clock готов", "когда CPU свободен", "раз в секунду, терпит мс"],
        ]
      : [
          [
            "display проснулся",
            "в очереди с link/clock",
            "кадр может стартовать позже",
          ],
          ["link на SET", "держит CPU квантами 1 мс", "отодвигает кадр"],
          ["все prio 2", "round-robin 1 мс", "< 20 кадров/с возможно"],
        ];

  return (
    <Stack gap={16}>
      <Row gap={8}>
        <Button
          variant={mode === "ours" ? "primary" : "secondary"}
          onClick={() => setMode("ours")}
        >
          Наши 3 · 2 · 1
        </Button>
        <Button
          variant={mode === "equal" ? "primary" : "secondary"}
          onClick={() => setMode("equal")}
        >
          Все приоритет 2
        </Button>
      </Row>
      <Table headers={["Ситуация", "Кто на CPU", "Смысл"]} rows={rows} />
      <div
        style={{
          border: `1px solid ${theme.stroke.secondary}`,
          borderRadius: 8,
          padding: 12,
          background: theme.fill.tertiary,
        }}
      >
        <Stack gap={8}>
          <Text weight="medium">Развести в ответе</Text>
          <Text tone="secondary">
            Приоритет — кто идёт, когда несколько готовы. Мьютекс I2C — чтобы
            транзакции не перемешались. Одинаковый приоритет ломает гарантию
            кадра, но не отменяет мьютекс.
          </Text>
        </Stack>
      </div>
    </Stack>
  );
}

function SyncView() {
  const [step, setStep] = useCanvasState("syncStep", 0);
  const steps = [
    {
      title: "Порядок: снимок, потом шина",
      body: "display копирует published и отпускает state_lock до oled_flush. SET берёт снимок и только внутри него трогает I2C.",
    },
    {
      title: "I2C на всю транзакцию",
      body: "i2c_lock в i2c.c держит мьютекс даже на bus_recover. Вторая задача не входит в HAL посреди передачи.",
    },
    {
      title: "UART TX один писатель",
      body: "tx_lock сериализует uart_print из link и clock, очередь передачи не портится.",
    },
  ];
  const s = steps[step] ?? steps[0];
  return (
    <Stack gap={16}>
      <Row gap={8} wrap>
        {steps.map((st, i) => (
          <Button
            key={st.title}
            variant={i === step ? "primary" : "ghost"}
            onClick={() => setStep(i)}
          >
            {i + 1}. {st.title}
          </Button>
        ))}
      </Row>
      <Callout tone="info">{s.body}</Callout>
      <Table
        headers={["Объект", "Кто пишет", "Кто читает"]}
        rows={[
          ["state_lock", "clock, SET", "display, GET"],
          ["bus I2C", "все транзакции", "по очереди"],
          ["uart TX", "link, clock", "по очереди"],
          ["RX очередь", "USART6 ISR", "link"],
        ]}
      />
    </Stack>
  );
}

function IsrView() {
  return (
    <Stack gap={16}>
      <Grid columns={2} gap={12}>
        <Card>
          <CardHeader>
            <Text weight="medium">Не задача</Text>
          </CardHeader>
          <CardBody>
            <Text tone="secondary">
              USART6_IRQHandler вызывает HAL_UART_IRQHandler, кладёт байт в FIFO,
              vTaskNotifyGiveFromISR(link). Планировщик задачи из ISR не
              переключает.
            </Text>
          </CardBody>
        </Card>
        <Card>
          <CardHeader>
            <Text weight="medium">NVIC приоритет 6</Text>
          </CardHeader>
          <CardBody>
            <Text tone="secondary">
              Потолок API из прерывания — 5. Шесть безопасно для *FromISR.
              SysTick — отдельно, это тик ядра.
            </Text>
          </CardBody>
        </Card>
      </Grid>
      <Code>{`HAL_UART_RxCpltCallback(...) {
  fifo_push(&rx_fifo, rx_byte);
  vTaskNotifyGiveFromISR(link_task, &woken);
  portYIELD_FROM_ISR(woken);
}`}</Code>
      <Text tone="secondary">
        link спит в ulTaskNotifyTake — это аналог бинарного семафора из пособия,
        отдельный семафор ядра на каждый байт не нужен.
      </Text>
    </Stack>
  );
}

function Lab3View() {
  const [side, setSide] = useCanvasState<"lab3" | "lab4">("labSide", "lab3");
  const lab3 = [
    "Один app_poll в main",
    "Кадр только если показания изменились",
    "Шину I2C трогает только цикл",
    "UART: опрос очереди каждый проход",
    "Мьютексы не нужны",
  ];
  const lab4 = [
    "Три задачи + USART6 ISR",
    "Кадр каждые 40 мс + счётчик 00…99",
    "I2C под мьютексом, наследование prio",
    "link спит на task notify",
    "Тот же протокол и клиент",
  ];
  const lines = side === "lab3" ? lab3 : lab4;
  return (
    <Stack gap={16}>
      <Row gap={8}>
        <Button
          variant={side === "lab3" ? "primary" : "secondary"}
          onClick={() => setSide("lab3")}
        >
          Лабораторная №3
        </Button>
        <Button
          variant={side === "lab4" ? "primary" : "secondary"}
          onClick={() => setSide("lab4")}
        >
          Лабораторная №4
        </Button>
      </Row>
      <Stack gap={8}>
        {lines.map((line) => (
          <Row key={line} gap={8} align="start">
            <Pill tone="neutral">•</Pill>
            <Text>{line}</Text>
          </Row>
        ))}
      </Stack>
      <Callout tone="info">
        Содержание часов не менялось. Поменялся каркас: из одного цикла выросли
        разные темпы и защита общих ресурсов.
      </Callout>
    </Stack>
  );
}

function CheatView() {
  return (
    <Stack gap={12}>
      {[
        {
          q: "Какие задачи?",
          a: "display, link, clock. Плюс USART6 — обработчик, не задача.",
        },
        {
          q: "Что делает display?",
          a: "Каждые 40 мс кадр со счётчиком, oled_flush ~23 мс, потом сон. Пока спит — работают остальные.",
        },
        {
          q: "Приоритеты и зачем?",
          a: "3·2·1. Кадр нельзя откладывать. Команда важнее редкого опроса часов. Пока display спит, низкие задачи всё равно бегут.",
        },
        {
          q: "Если приоритет одинаковый?",
          a: "Round-robin 1 мс. Кадр не стартует сразу. SET может сдвинуть кадр ниже 20/с. Мьютекс шину всё равно защищает.",
        },
        {
          q: "Синхронизация?",
          a: "Мьютекс снимка, I2C с наследованием prio, UART TX. Приём — notify из ISR + FIFO.",
        },
        {
          q: "Отличие от ЛР3?",
          a: "Тот же протокол и железо. Был app_poll и кадр по изменению; стали задачи, 25 кадров/с, мьютексы.",
        },
      ].map((item) => (
        <CollapsibleSection
          key={item.q}
          title={item.q}
          defaultOpen={false}
        >
          <Text>{item.a}</Text>
        </CollapsibleSection>
      ))}
    </Stack>
  );
}

export default function Lab4DefenseCanvas() {
  const [topic, setTopic] = useCanvasState<Topic>("topic", "map");

  return (
    <Stack gap={20} style={{ maxWidth: 960, margin: "0 auto", padding: 16 }}>
      <Stack gap={8}>
        <H1>Лабораторная №4 — интерактив к защите</H1>
        <Text tone="secondary">
          Вариант 1 «Часы», FreeRTOS. Переключайте разделы и сценарии, чтобы
          увидеть, кто держит CPU, кто ждёт мьютекс и что говорить преподавателю.
        </Text>
      </Stack>
      <TopicNav active={topic} onChange={setTopic} />
      <Divider />
      {topic === "map" ? <MapView /> : null}
      {topic === "tasks" ? <TasksView /> : null}
      {topic === "scheduler" ? (
        <Stack gap={12}>
          <H2>Планировщик и моменты времени</H2>
          <SchedulerSim />
        </Stack>
      ) : null}
      {topic === "priority" ? (
        <Stack gap={12}>
          <H2>Приоритеты</H2>
          <PriorityView />
        </Stack>
      ) : null}
      {topic === "sync" ? (
        <Stack gap={12}>
          <H2>Синхронизация</H2>
          <SyncView />
        </Stack>
      ) : null}
      {topic === "isr" ? (
        <Stack gap={12}>
          <H2>Прерывание USART6</H2>
          <IsrView />
        </Stack>
      ) : null}
      {topic === "lab3" ? (
        <Stack gap={12}>
          <H2>Лабораторная №3 и №4</H2>
          <Lab3View />
        </Stack>
      ) : null}
      {topic === "cheat" ? (
        <Stack gap={12}>
          <H2>Шпаргалка</H2>
          <CheatView />
        </Stack>
      ) : null}
      <Text tone="tertiary" size="small">
        Источник: прошивка lab4/source (app.c, uart.c, i2c.c) и lab4/defense.md
      </Text>
    </Stack>
  );
}