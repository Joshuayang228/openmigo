import { randomUUID } from 'node:crypto'
import { getDatabase } from '../../storage/database'
import { ensureLifeSchema } from '../core/persistence/life-schema'

type MaterialObservationAttemptStatus = 'started' | 'succeeded' | 'failed'
export interface MaterialObservationAttempt {
  id: string
  roleId: string
  sessionId: string
  messageId: string
  imageIndex: number
  source: string
  status: MaterialObservationAttemptStatus
  reason: string
  attemptedAt: number
  completedAt: number | null
}

async function ensureTable(): Promise<void> {
  await ensureLifeSchema()
}

export async function recordMaterialObservationAttempt(input: Omit<MaterialObservationAttempt, 'id'>): Promise<MaterialObservationAttempt> {
  await ensureTable()
  const row = { ...input, id: randomUUID() }
  const db = await getDatabase()
  db.run('INSERT INTO companion_material_observation_attempts (id, role_id, session_id, message_id, image_index, source, status, reason, attempted_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [row.id, row.roleId, row.sessionId, row.messageId, row.imageIndex, row.source, row.status, row.reason, row.attemptedAt, row.completedAt])
  return row
}
