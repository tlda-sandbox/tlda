export function isChoiceDismissInput(input) {
  return Boolean(input && typeof input === 'object' && !Array.isArray(input) && input.dismissed === true)
}

export function validateChoiceTaskDismiss(task, actor, input) {
  const choice = task?.metadata?.choice
  if (!choice || !actor || actor !== task.agent) throw new Error('Only the assignee can dismiss this choice task')
  if (!isChoiceDismissInput(input) || input.optionIndex !== undefined || input.text !== undefined) {
    throw new Error('Dismissal cannot include an option or text answer')
  }
  if (choice.answer) throw new Error(`Choice task ${task.id} was already answered`)
  if (choice.dismissed) return { replay: true, dismissed: true }
  if (task.status === 'done' || task.status === 'retracted') throw new Error(`Choice task ${task.id} is ${task.status}`)
  return { replay: false, dismissed: true }
}

export function choiceTaskAnswer(task, actor, input) {
  const choice = task?.metadata?.choice
  if (!choice || !actor || actor !== task.agent) throw new Error('Only the assignee can answer this choice task')
  if (input?.dismissed !== undefined) throw new Error('Choose an available option or enter an answer')
  if (choice.dismissed) throw new Error(`Choice task ${task.id} was already dismissed`)
  if (choice.answer) return choice.answer
  if (task.status === 'done' || task.status === 'retracted') throw new Error(`Choice task ${task.id} is ${task.status}`)
  if (Number.isInteger(input?.optionIndex) && input.text === undefined) {
    const option = choice.options[input.optionIndex]
    if (option) return { optionIndex: input.optionIndex, text: option.command }
  } else if (input?.optionIndex === undefined && typeof input?.text === 'string' && input.text.trim()) {
    return { text: input.text.trim() }
  }
  throw new Error('Choose an available option or enter an answer')
}
