/** 只消费主会话新写入的事件。一个 turn 可以接入多条微信消息。 */
export class ChatReplies {
  constructor(onError) {
    this.onError = onError
    this.routes = new Map()
    this.deliver = null
    this.toolText = ''
    this.sending = Promise.resolve()
  }

  track(message, deliver) {
    this.routes.set(message.id, deliver)
  }

  observe({ type, data }) {
    if (type === 'user/message' && this.routes.has(data.id)) {
      if (this.toolText) this.send(this.toolText)
      this.deliver = this.routes.get(data.id)
      this.routes.delete(data.id)
      this.toolText = ''
    } else if (type === 'assistant/message' && !data.interrupted) {
      const blocks = data.message.content
      const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('')
      if (!text) return
      if (blocks.some((block) => block.type === 'tool-call')) {
        // 有些工具会直接结束回合，那时才把随工具写的正文当回复。
        this.toolText = text
      } else {
        this.toolText = ''
        this.send(text)
      }
    } else if (type === 'turn/end') {
      if (this.toolText && data.reason?.kind === 'completed') this.send(this.toolText)
      this.toolText = ''
    }
  }

  send(text) {
    const deliver = this.deliver
    if (deliver) this.sending = this.sending.then(() => deliver(text)).catch(this.onError)
  }
}
