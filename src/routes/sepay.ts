
/**
 * SePay Webhook Route — xử lý callback từ SePay khi có giao dịch banking.
 * Requirements: 2.5, 2.6, 2.7, 2.8, 2.9, 2.10, 2.11, 2.12, 8.2, 8.5
 */
import { Hono } from 'hono'
import type { AppEnv } from '../types'
import type { SepayWebhookPayload } from '../types/sepay'
import type { DbDeposit, DbUser } from '../types/db'
import { sepayAuth } from '../middleware/sepay-auth'
import { transactionService } from '../services/transaction'
import { DEPOSIT_TTL_MS } from '../services/deposit-policy'
import { readDepositLimits } from '../services/deposit-limits'
import { resolveBotToken } from '../services/telegram-config'
import { sendMessage } from '../bot/telegram-api'
import { formatCurrency } from '../utils/format'

/**
 * Mã chuyển khoản nội bộ: "NAP" + 4-17 ký tự alphanumeric.
 */
const TRANSFER_CODE_REGEX = /NAP[A-Z0-9]{4,17}/i

/**
 * Trích mã chuyển khoản nội bộ từ payload SePay.
 * Ưu tiên code, fallback content.
 */
function extractTransferCode(payload: SepayWebhookPayload): string | null {
  const fromCode = payload.code?.match(TRANSFER_CODE_REGEX)
  if (fromCode) return fromCode[0].toUpperCase()

  const fromContent = payload.content?.match(TRANSFER_CODE_REGEX)
  if (fromContent) return fromContent[0].toUpperCase()

  return null
}

const sepayWebhook = new Hono<AppEnv>()

// Apply sepay-auth middleware
sepayWebhook.use('/sepay', sepayAuth)

sepayWebhook.post('/sepay', async (c) => {
  const db = c.env.DB

  // Log webhook request received
  console.log('[SePay] Webhook received')

  // Parse payload
  let payload: SepayWebhookPayload
  try {
    payload = await c.req.json<SepayWebhookPayload>()
  } catch (err) {
    console.error('[SePay] Invalid webhook JSON:', err)
    return c.json({ success: true })
  }

  // Log incoming transaction information
  console.log('[SePay] Payload received:', {
    id: payload.id,
    transferType: payload.transferType,
    transferAmount: payload.transferAmount,
    code: payload.code,
    content: payload.content,
  })

  // Only process incoming transfers
  if (payload.transferType !== 'in') {
    console.log('[SePay] Ignored non-incoming transaction')
    return c.json({ success: true })
  }

  // Idempotency check
  const existingDeposit = await db
    .prepare('SELECT id FROM deposits WHERE sepay_transaction_id = ?')
    .bind(String(payload.id))
    .first<{ id: number }>()

  if (existingDeposit) {
    console.log('[SePay] Transaction already processed:', payload.id)
    return c.json({ success: true })
  }

  // Extract transfer code
  const transferCode = extractTransferCode(payload)

  if (!transferCode) {
    console.warn(
      '[SePay] No transfer code found. code/content:',
      payload.code,
      payload.content
    )
    return c.json({ success: true })
  }

  console.log('[SePay] Transfer code extracted:', transferCode)

  // Find pending deposit
  const deposit = await db
    .prepare(
      `SELECT *, strftime('%s','now') - strftime('%s', created_at) AS age_sec
       FROM deposits
       WHERE transfer_code = ? AND status = 'pending'`
    )
    .bind(transferCode)
    .first<DbDeposit & { age_sec: number }>()

  if (!deposit) {
    console.warn(
      '[SePay] No pending deposit found for transfer_code:',
      transferCode
    )
    return c.json({ success: true })
  }

  // Check deposit TTL
  if (deposit.age_sec * 1000 > DEPOSIT_TTL_MS) {
    console.warn(
      '[SePay] Deposit expired (>15m), skip crediting:',
      transferCode
    )
    return c.json({ success: true })
  }

  // Validate deposit limits
  const { min: minAmount, max: maxAmount } = await readDepositLimits(db)

  if (
    payload.transferAmount < minAmount ||
    payload.transferAmount > maxAmount
  ) {
    console.warn(
      '[SePay] Amount out of range:',
      payload.transferAmount,
      `(allowed ${minAmount}-${maxAmount})`
    )
    return c.json({ success: true })
  }

  // Get user info
  const user = await db
    .prepare('SELECT * FROM users WHERE id = ?')
    .bind(deposit.user_id)
    .first<DbUser>()

  if (!user) {
    console.warn('[SePay] User not found for deposit:', deposit.id)
    return c.json({ success: true })
  }

  // Execute deposit transaction
  const result = await transactionService.executeDeposit(
    db,
    deposit.id,
    user.id,
    payload.transferAmount,
    String(payload.id)
  )

  console.log('[SePay] Deposit execution result:', result)

  // Notify user on successful deposit
  if (result.success && result.newBalance !== undefined) {
    const botToken = await resolveBotToken(db, c.env)

    const notificationText = [
      '✅ Nạp tiền thành công!',
      '',
      `💰 Số tiền: ${formatCurrency(payload.transferAmount)}`,
      `💳 Số dư mới: ${formatCurrency(result.newBalance)}`,
      '',
      '🛒 Bạn có thể mua hàng ngay!',
    ].join('\n')

    const notificationPromise = sendMessage(
      botToken,
      user.telegram_id,
      notificationText,
      { parse_mode: 'HTML' }
    ).catch((err) => {
      console.error('[SePay] Failed to send notification:', err)
    })

    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(notificationPromise)
    }
  }

  // Always return success
  return c.json({ success: true })
})

export { sepayWebhook }
