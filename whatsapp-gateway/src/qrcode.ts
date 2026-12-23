import QRCode from 'qrcode'

/**
 * Converte o QR Code recebido do evento connection.update do Baileys em um
 * Data URL (PNG base64) para exibição no frontend do CRM.
 *
 * O QR Code NÃO é gerado localmente: ele vem diretamente do Baileys via
 * connection.update.qr. Esta função apenas codifica para exibição.
 */
export function qrToDataURL(qr: string): Promise<string> {
  return QRCode.toDataURL(qr, {
    type: 'image/png',
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 300,
  })
}
