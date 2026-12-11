import { createMemo, createSignal, For, onCleanup, onMount } from 'solid-js';
import { render } from 'solid-js/web';
import { currentWidget } from 'zebar';

const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });
const weekdays = Array.from({ length: 7 }, (_, index) => weekdayFormat.format(new Date(2024, 0, index + 1)));

function monthRows(month) {
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const firstDay = new Date(year, monthIndex, 1);
  const mondayOffset = (firstDay.getDay() + 6) % 7;
  return Array.from({ length: 6 }, (_, week) =>
    Array.from({ length: 7 }, (_, day) => new Date(year, monthIndex, 1 - mondayOffset + week * 7 + day)),
  );
}

function Calendar() {
  const [today, setToday] = createSignal(new Date());
  const [month, setMonth] = createSignal(today());
  const weeks = createMemo(() => monthRows(month()));
  let widget;
  let closing = false;

  function moveMonth(step) {
    setMonth(date => new Date(date.getFullYear(), date.getMonth() + step, 1));
  }

  function showToday() {
    const now = new Date();
    setToday(now);
    setMonth(now);
  }

  function closeCalendar() {
    if (closing) return;
    closing = true;
    void widget.close().catch(error => {
      closing = false;
      console.error('Could not close the calendar.', error);
    });
  }

  onMount(() => {
    widget = currentWidget();
    const handleKey = event => {
      if (event.key === 'Escape') closeCalendar();
    };
    window.addEventListener('keydown', handleKey);
    onCleanup(() => window.removeEventListener('keydown', handleKey));
    void widget.tauriWindow.listen('tauri://blur', closeCalendar)
      .catch(error => console.error('Could not watch calendar focus.', error));
  });

  return (
    <main class="calendar" aria-labelledby="calendar-month">
      <header class="calendar-header">
        <h1 id="calendar-month" aria-live="polite">{monthFormat.format(month())}</h1>
        <div class="calendar-navigation">
          <button type="button" title="Previous month" aria-label="Previous month" onClick={() => moveMonth(-1)}>‹</button>
          <button type="button" title="Next month" aria-label="Next month" onClick={() => moveMonth(1)}>›</button>
        </div>
      </header>

      <table class="calendar-days" aria-labelledby="calendar-month">
        <thead>
          <tr><For each={weekdays}>{day => <th scope="col">{day}</th>}</For></tr>
        </thead>
        <tbody>
          <For each={weeks()}>{week => (
            <tr>
              <For each={week}>{day => {
                const isToday = () => day.toDateString() === today().toDateString();
                return (
                  <td classList={{ 'outside-month': day.getMonth() !== month().getMonth() }}>
                    <span class="calendar-day" aria-current={isToday() ? 'date' : undefined}>
                      <span class="visually-hidden">{dayFormat.format(day)}</span>
                      <span aria-hidden="true">{day.getDate()}</span>
                    </span>
                  </td>
                );
              }}</For>
            </tr>
          )}</For>
        </tbody>
      </table>

      <footer class="calendar-footer">
        <button type="button" onClick={showToday}>Today</button>
        <button type="button" onClick={closeCalendar}>Close</button>
      </footer>
    </main>
  );
}

render(() => <Calendar />, document.getElementById('root'));
