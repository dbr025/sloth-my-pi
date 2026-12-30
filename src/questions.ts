/** Render structured OMP questions using text and native controls only. */
export function renderQuestion(
  request: Record<string, any>,
  send: (reply: Record<string, unknown>) => void,
): HTMLElement {
  const panel = document.createElement('section');
  panel.className = 'pi-question';
  panel.setAttribute('aria-label', 'Assistant question');
  const heading = document.createElement('h3');
  heading.textContent = typeof request.title === 'string' ? request.title : 'Your input';
  panel.append(heading);
  const form = document.createElement('form');
  panel.append(form);
  let answered = false;
  const questions = (Array.isArray(request.questions) ? request.questions : []).map(
    (question: Record<string, any>, index: number) => {
      const group = document.createElement('fieldset');
      const legend = document.createElement('legend');
      legend.textContent = String(question.question || question.header || 'Question');
      group.append(legend);
      const choices: HTMLInputElement[] = [];
      const groupName = `pi-question-${Math.random().toString(36).slice(2)}-${index}`;
      for (const option of Array.isArray(question.options) ? question.options : []) {
        if (!option || typeof option.label !== 'string') continue;
        const choice = document.createElement('input');
        choice.type = 'radio';
        choice.name = groupName;
        choice.value = option.label;
        const label = document.createElement('label');
        label.append(choice, document.createTextNode(option.label));
        if (typeof option.description === 'string') {
          const description = document.createElement('small');
          description.textContent = option.description;
          label.append(description);
        }
        group.append(label);
        choices.push(choice);
      }
      const custom = document.createElement('textarea');
      custom.rows = 2;
      custom.placeholder = choices.length ? 'Or write your answer' : 'Write your answer';
      custom.setAttribute('aria-label', 'Your own answer');
      custom.addEventListener('input', () => {
        if (custom.value.trim()) choices.forEach((choice) => (choice.checked = false));
        update();
      });
      choices.forEach((choice) =>
        choice.addEventListener('change', () => {
          if (choice.checked) custom.value = '';
          update();
        }),
      );
      group.append(custom);
      form.append(group);
      return { id: question.id, choices, custom };
    },
  );
  const actions = document.createElement('div');
  actions.className = 'pi-question-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Dismiss';
  cancel.className = 'secondary';
  const accept = document.createElement('button');
  accept.type = 'submit';
  accept.textContent = 'Submit';
  accept.disabled = true;
  actions.append(cancel, accept);
  form.append(actions);
  function update() {
    accept.disabled =
      answered ||
      !questions.length ||
      !questions.every((q) => q.custom.value.trim() || q.choices.some((choice) => choice.checked));
  }
  function finish(reply: Record<string, unknown>) {
    if (answered) return;
    answered = true;
    send({ type: 'extension_ui_response', id: request.id, ...reply });
    panel.dataset.answered = 'true';
    form
      .querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>('input,textarea,button')
      .forEach((control) => (control.disabled = true));
  }
  cancel.addEventListener('click', () => finish({ cancelled: true }));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    update();
    if (accept.disabled) return;
    finish({
      answers: questions.map((q) => ({
        id: q.id,
        selectedOptions: q.choices.filter((choice) => choice.checked).map((choice) => choice.value),
        ...(q.custom.value.trim() ? { customInput: q.custom.value.trim() } : {}),
      })),
    });
  });
  return panel;
}
