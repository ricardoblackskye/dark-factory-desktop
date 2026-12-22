export interface BaseSourceEvent {
  repo: string
  issue: number
  commentId: string | null
  author: string
  body: string
  timestamp: string
}

export interface IssueLabelledEvent extends BaseSourceEvent {
  type: 'issue-labelled'
  label: string
  commentId: null
}

export interface CommentCreatedEvent extends BaseSourceEvent {
  type: 'comment-created'
  commentId: string
}

export type SourceEvent = IssueLabelledEvent | CommentCreatedEvent

export interface PollResult {
  events: SourceEvent[]
  rateLimited?: boolean
  retryAfterMs?: number
}

export interface IssueSource {
  readonly name: string
  poll(repo: string): Promise<PollResult>
}
