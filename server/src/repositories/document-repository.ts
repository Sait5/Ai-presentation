import type { Prisma, PrismaClient } from '../generated/prisma/client.js'
import { documentInputSchema, type DocumentInput } from '../contracts/document.js'
import { HttpError } from '../middleware/errors.js'

function lockOwner(tx: Prisma.TransactionClient, ownerId: string) {
  return tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerId}::uuid FOR UPDATE`
}

async function validateImages(tx: Prisma.TransactionClient, ownerId: string, { content }: DocumentInput) {
  const ids = [...new Set(content.kind === 'presentation'
    ? content.slides.flatMap(slide => slide.image ? [slide.image.assetId] : [])
    : content.kind === 'text' ? content.blocks.flatMap(block => block.type === 'image' ? [block.assetId] : []) : [])]
  if (ids.length && await tx.imageAsset.count({ where: { ownerId, id: { in: ids } } }) !== ids.length) {
    throw new HttpError(422, 'IMAGE_NOT_FOUND', 'Одно из изображений недоступно вашему аккаунту')
  }
}

async function createDocument(tx: Prisma.TransactionClient, ownerId: string, data: DocumentInput) {
  await validateImages(tx, ownerId, data)
  const user = await tx.user.findUniqueOrThrow({ where: { id: ownerId } })
  if (!user.isAdmin && user.documentsCreated >= 8) throw new HttpError(422, 'DOCUMENT_QUOTA', 'Использованы все 8 созданий документов. Word, Excel, презентации и копии считаются вместе. Удаление не восстанавливает лимит.')
  await tx.user.update({ where: { id: ownerId }, data: { documentsCreated: { increment: 1 } } })
  return tx.document.create({ data: {
    ...data, kind: data.content.kind, ownerId,
    versions: { create: { ...data, kind: data.content.kind, revision: 1, reason: 'created' } },
  } })
}

export function documentRepository(db: PrismaClient) {
  return {
    list: (ownerId: string, page: number) => db.$transaction([
      db.document.findMany({ where: { ownerId }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 20, take: 20,
        select: { id: true, title: true, kind: true, purpose: true, revision: true, updatedAt: true, createdAt: true } }),
      db.document.count({ where: { ownerId } }),
    ]),
    get: (ownerId: string, id: string) => db.document.findFirst({ where: { id, ownerId } }),
    quota: async (ownerId: string) => {
      const user = await db.user.findUniqueOrThrow({ where: { id: ownerId }, select: { isAdmin: true, documentsCreated: true } })
      return { used: user.documentsCreated, limit: user.isAdmin ? null : 8, isAdmin: user.isAdmin }
    },
    create: (ownerId: string, data: DocumentInput) => db.$transaction(async tx => {
      await lockOwner(tx, ownerId)
      return createDocument(tx, ownerId, data)
    }),
    duplicate: (ownerId: string, id: string) => db.$transaction(async tx => {
      await lockOwner(tx, ownerId)
      const doc = await tx.document.findFirst({ where: { id, ownerId } })
      if (!doc) throw new HttpError(404, 'DOCUMENT_NOT_FOUND', 'Документ не найден')
      return createDocument(tx, ownerId, documentInputSchema.parse({
        title: `${doc.title.slice(0, 280)} — копия`, purpose: doc.purpose, content: doc.content,
      }))
    }),
    async update(ownerId: string, id: string, data: DocumentInput, expectedRevision: number) {
      return db.$transaction(async (tx) => {
        await lockOwner(tx, ownerId)
        const current = await tx.document.findFirst({ where: { id, ownerId } })
        if (!current) throw new HttpError(404, 'DOCUMENT_NOT_FOUND', 'Документ не найден')
        await validateImages(tx, ownerId, data)
        if (current.kind !== data.content.kind) throw new HttpError(422, 'KIND_MISMATCH', 'Вид существующего документа нельзя менять')
        const updated = await tx.document.updateMany({ where: { id, ownerId, revision: expectedRevision }, data: { ...data, revision: { increment: 1 } } })
        if (!updated.count) throw new HttpError(409, 'REVISION_CONFLICT', 'Документ изменён в другом окне. Ваши правки сохранены в редакторе.')
        await tx.documentVersion.create({ data: { ...data, documentId: id, kind: data.content.kind, revision: expectedRevision + 1, reason: 'manualSave' } })
        return tx.document.findUniqueOrThrow({ where: { id } })
      })
    },
    remove: (ownerId: string, id: string) => db.$transaction(async tx => {
      await lockOwner(tx, ownerId)
      if (!await tx.document.findFirst({ where: { id, ownerId }, select: { id: true } })) return { count: 0 }

      // Include older snapshots so an image used only in history is either retained or cleaned up correctly.
      const unsharedImages = await tx.$queryRaw<{ asset_id: string }[]>`
        WITH snapshots AS (
          SELECT id AS document_id, content FROM "Document" WHERE "ownerId" = ${ownerId}::uuid
          UNION ALL
          SELECT version."documentId", version.content
          FROM "DocumentVersion" AS version
          JOIN "Document" AS document ON document.id = version."documentId"
          WHERE document."ownerId" = ${ownerId}::uuid
        )
        SELECT image.asset_id #>> '{}' AS asset_id
        FROM snapshots
        CROSS JOIN LATERAL (
          SELECT jsonb_path_query(content, '$.slides[*].image.assetId') AS asset_id
          UNION ALL
          SELECT jsonb_path_query(content, '$.blocks[*] ? (@.type == "image").assetId')
        ) AS image
        JOIN "ImageAsset" AS asset
          ON asset.id::text = (image.asset_id #>> '{}') AND asset."ownerId" = ${ownerId}::uuid
        GROUP BY image.asset_id
        HAVING bool_and(document_id = ${id}::uuid)
      `
      const removed = await tx.document.deleteMany({ where: { id, ownerId } })
      if (unsharedImages.length) {
        await tx.imageAsset.deleteMany({ where: { ownerId, id: { in: unsharedImages.map(image => image.asset_id) } } })
      }
      return removed
    }),
  }
}
