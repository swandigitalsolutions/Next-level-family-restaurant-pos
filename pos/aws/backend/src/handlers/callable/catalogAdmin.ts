/**
 * Catalog + category management — Lambda port of
 * firebase/functions/src/callable/catalogAdmin.ts. admin/manager only.
 * Category create/update/delete (category.*) and item create/price-change/
 * delete (menu.item.*) are audited.
 */
import { dispatch } from "../../lib/callable";
import { HttpError, assertManager } from "../../lib/authz";
import { salesChannelForKind } from "../../lib/config";
import { toFloat, toOptionalStock, MAX_BILL_AMOUNT } from "../../lib/money";
import { lower } from "../../lib/normalize";
import { writeAudit } from "../../lib/audit";
import { getPool } from "../../lib/db";
import { randomUUID, createHash } from "crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { menuImagesDir, CARD_WIDTH, CARD_HEIGHT } from "../../lib/assets";

/** A phone photo is a few MB; anything much past this is not a dish photo. */
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const ACCEPTED_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

const kindOf = (v: unknown): "food" | "alcohol" | "cafe" => {
  const s = String(v).toLowerCase();
  return s === "alcohol" ? "alcohol" : s === "cafe" ? "cafe" : "food";
};

/** The two statuses the schema allows. Anything else used to reach the CHECK
 * constraint and come back as a generic 500. */
const statusOf = (v: unknown): "active" | "inactive" => {
  const s = String(v ?? "").trim().toLowerCase();
  if (s !== "active" && s !== "inactive") throw new HttpError(422, "invalid-argument", "status must be active or inactive");
  return s;
};

/** A menu price: a plain amount in rupees with at most two decimals, above
 * zero and at most MAX_MENU_PRICE. "123.456" used to be rounded without a word
 * and "1e3" read as 1000; a ₹0 dish sold for nothing (complimentary food is a
 * discount on the bill, not a free item). */
export const MAX_MENU_PRICE = 100_000;
const PLAIN_PRICE = /^\d{1,6}(\.\d{1,2})?$/;
export const priceOf = (v: unknown): number => {
  const s = typeof v === "number" || typeof v === "string" ? String(v).trim() : "";
  if (!PLAIN_PRICE.test(s)) {
    toFloat(v, "price"); // keeps the existing "valid number" / "cannot be negative" messages
    throw new HttpError(422, "invalid-argument", "Enter the price as a plain amount with at most 2 decimals, e.g. 249 or 249.50");
  }
  const p = Number(s);
  if (p <= 0) throw new HttpError(422, "invalid-argument", "The price must be more than ₹0. Give a free item as a discount on the bill.");
  if (p > MAX_MENU_PRICE || p > MAX_BILL_AMOUNT) throw new HttpError(422, "invalid-argument", `That price is too large (the most is ₹${MAX_MENU_PRICE.toLocaleString("en-IN")})`);
  return p;
};
const taxRateOf = (v: unknown): number => {
  const t = toFloat(v, "tax_rate");
  if (t > 40) throw new HttpError(422, "invalid-argument", "tax_rate cannot be more than 40%");
  return t;
};

/** JPEG, PNG or WEBP by their magic bytes, or null. */
export function photoSignature(b: Buffer): "jpeg" | "png" | "webp" | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}

/* A dish photo is either one uploaded here (/assets/...) or an https link.
   Anything else stored here is rendered as an <img> on every till and guest
   phone, and handed to the public website: a javascript:/data: URL, an http
   link the till's CSP will not load anyway, or a path out of /assets. */
const SAFE_ASSET = /^\/assets\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SAFE_LINK = /^https:\/\/[^\s"'<>\\]+$/i;
export function imagePathOf(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (s.length <= 500 && ((SAFE_ASSET.test(s) && !s.includes("..")) || SAFE_LINK.test(s))) return s;
  throw new HttpError(422, "invalid-argument", "The photo must be one uploaded here, or an https:// link.");
}

export const handler = dispatch({
  async upsertCategory(body, event) {
    const caller = assertManager(event as any);
    const pool = await getPool();
    const kind = kindOf(body?.kind);
    const id = body?.id ? String(body.id) : null;
    const name = String(body?.name ?? "").trim();
    if (!id && !name) throw new HttpError(422, "invalid-argument", "Category name is required");

    if (!id) {
      const dup = await pool.query("SELECT 1 FROM categories WHERE kind=$1 AND name_lower=$2 LIMIT 1", [kind, lower(name)]);
      if (dup.rowCount) throw new HttpError(409, "already-exists", "A category with this name already exists");
      const maxRes = await pool.query("SELECT coalesce(max(sort_order), -1) AS m FROM categories WHERE kind=$1", [kind]);
      const newId = "cat_" + randomUUID();
      const sortOrder = Number(maxRes.rows[0].m) + 1;
      await pool.query(
        `INSERT INTO categories (id, kind, sales_channel, name, name_lower, sort_order, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'active',now(),now())`,
        [newId, kind, salesChannelForKind(kind), name, lower(name), sortOrder],
      );
      await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "category.create", entityType: "category", entityId: newId, details: { kind, name } });
      return { id: newId, kind, salesChannel: salesChannelForKind(kind), name, sortOrder, status: "active" };
    }

    const cur = await pool.query("SELECT * FROM categories WHERE id=$1", [id]);
    if (!cur.rowCount) throw new HttpError(404, "not-found", "Category not found");
    const c = cur.rows[0];
    const newName = name || c.name;
    const status = body?.status ? statusOf(body.status) : c.status;
    await pool.query("UPDATE categories SET name=$2, name_lower=$3, status=$4, updated_at=now() WHERE id=$1", [id, newName, lower(newName), status]);
    if (newName !== c.name) {
      await pool.query("UPDATE catalog SET category_name=$2, updated_at=now() WHERE category_id=$1", [id, newName]);
    }
    await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "category.update", entityType: "category", entityId: id, details: { kind: c.kind, name: { from: c.name, to: newName }, status: { from: c.status, to: status } } });
    return { id, ...c, name: newName, status };
  },

  async deleteCategory(body, event) {
    const caller = assertManager(event as any);
    const pool = await getPool();
    const id = String(body?.id ?? "");
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    const cur = await pool.query("SELECT kind, name FROM categories WHERE id=$1", [id]);
    if (!cur.rowCount) throw new HttpError(404, "not-found", "Category not found");
    const active = await pool.query("SELECT 1 FROM catalog WHERE category_id=$1 AND status='active' LIMIT 1", [id]);
    if (active.rowCount) throw new HttpError(409, "failed-precondition", "Cannot delete a category that still has active items");
    await pool.query("UPDATE categories SET status='inactive', updated_at=now() WHERE id=$1", [id]);
    await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "category.delete", entityType: "category", entityId: id, details: { kind: cur.rows[0].kind, name: cur.rows[0].name } });
    return { message: "Category deleted" };
  },

  async upsertCatalogItem(body, event) {
    const caller = assertManager(event as any);
    const pool = await getPool();
    const kind = kindOf(body?.kind);
    const id = body?.id ? String(body.id) : null;

    /* Two live items with the same name on one till are two identical
       buttons: the cashier cannot tell which is which, and the bill history
       cannot either. The bar sells one drink at several sizes, so there the
       bottle size is part of the name. Switched-off items do not count. */
    async function assertUniqueName(k: string, name: string, bottleSize: string | null, exceptId: string | null) {
      const clash = await pool.query(
        `SELECT 1 FROM catalog WHERE kind=$1 AND status='active' AND name_lower=$2
           AND coalesce(lower(bottle_size),'') = coalesce(lower($3),'') AND ($4::text IS NULL OR id <> $4) LIMIT 1`,
        [k, lower(name), bottleSize, exceptId],
      );
      if (clash.rowCount) {
        throw new HttpError(409, "already-exists", `"${name}"${bottleSize ? ` (${bottleSize})` : ""} is already on the menu.`);
      }
    }

    if (!id) {
      const name = String(body?.name ?? "").trim();
      if (!name) throw new HttpError(422, "invalid-argument", kind === "food" ? "Item name is required" : "Product name is required");
      const categoryId = String(body?.category_id ?? "");
      if (!categoryId) throw new HttpError(422, "invalid-argument", "category_id is required");
      const price = priceOf(body?.price);
      const stockQty = toOptionalStock(body?.stock_qty, "stock_qty");
      const taxRate = kind === "alcohol" ? taxRateOf(body?.tax_rate ?? 0) : 0;
      const catRes = await pool.query("SELECT name, sort_order FROM categories WHERE id=$1", [categoryId]);
      if (!catRes.rowCount) throw new HttpError(404, "not-found", "Category not found");
      await assertUniqueName(kind, name, kind === "alcohol" ? String(body?.bottle_size ?? "").trim() || null : null, null);

      const newId = `item_${kind}_` + randomUUID();
      await pool.query(
        `INSERT INTO catalog (id, kind, sales_channel, name, name_lower, category_id, category_name, category_sort,
           price, tax_rate, stock_qty, brand, bottle_size, description, status, image_path, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'active',$15,now(),now())`,
        [newId, kind, salesChannelForKind(kind), name, lower(name), categoryId, catRes.rows[0].name, catRes.rows[0].sort_order,
         price, taxRate, stockQty, kind === "alcohol" ? String(body?.brand ?? "").trim() || null : null,
         kind === "alcohol" ? String(body?.bottle_size ?? "").trim() || null : null,
         kind !== "alcohol" ? String(body?.description ?? "").trim() || null : null,
         imagePathOf(body?.image_url)],
      );
      await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "menu.item.create", entityType: kind === "food" ? "food_item" : kind === "cafe" ? "cafe_item" : "alcohol_item", entityId: newId, details: { name, price } });
      return { id: newId, kind, name, price, status: "active" };
    }

    const curRes = await pool.query("SELECT * FROM catalog WHERE id=$1", [id]);
    if (!curRes.rowCount) throw new HttpError(404, "not-found", "Item not found");
    const cur = curRes.rows[0];
    const has = (k: string) => Object.prototype.hasOwnProperty.call(body ?? {}, k);

    const name = has("name") ? String(body.name ?? "").trim() || cur.name : cur.name;
    const categoryId = has("category_id") ? String(body.category_id) : cur.category_id;
    const price = has("price") ? priceOf(body.price) : Number(cur.price);
    const stockQty = has("stock_qty") ? toOptionalStock(body.stock_qty, "stock_qty") : cur.stock_qty ?? null;
    const taxRate = cur.kind === "alcohol" && has("tax_rate") ? taxRateOf(body.tax_rate) : Number(cur.tax_rate) || 0;
    const description = has("description") ? String(body.description ?? "").trim() || null : cur.description ?? null;
    const brand = has("brand") ? String(body.brand ?? "").trim() || null : cur.brand ?? null;
    const bottleSize = has("bottle_size") ? String(body.bottle_size ?? "").trim() || null : cur.bottle_size ?? null;
    const status = has("status") ? statusOf(body.status) : cur.status;
    // Checked only when it changes: the editor sends the stored value back on
    // every save, and a price fix must not fail over an older photo path.
    const sentImage = has("image_url") ? String(body.image_url ?? "").trim() || null : undefined;
    const imagePath = sentImage === undefined || sentImage === (cur.image_path ?? null) ? cur.image_path ?? null : imagePathOf(sentImage);

    let categoryName = cur.category_name, categorySort = cur.category_sort;
    if (categoryId !== cur.category_id) {
      const catRes = await pool.query("SELECT name, sort_order FROM categories WHERE id=$1", [categoryId]);
      if (!catRes.rowCount) throw new HttpError(404, "not-found", "Category not found");
      categoryName = catRes.rows[0].name; categorySort = catRes.rows[0].sort_order;
    }
    // Renaming, resizing, or switching back on can create a clash too.
    if (status === "active" && (name !== cur.name || bottleSize !== (cur.bottle_size ?? null) || cur.status !== "active")) {
      await assertUniqueName(cur.kind, name, bottleSize, id);
    }

    await pool.query(
      `UPDATE catalog SET name=$2, name_lower=$3, category_id=$4, category_name=$5, category_sort=$6, price=$7,
         tax_rate=$8, stock_qty=$9, description=$10, image_path=$11, brand=$12, bottle_size=$13, status=$14, updated_at=now()
       WHERE id=$1`,
      [id, name, lower(name), categoryId, categoryName, categorySort, price, taxRate, stockQty, description, imagePath, brand, bottleSize, status],
    );
    const audit = (action: string, details: object) => writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action, entityType: cur.kind === "food" ? "food_item" : cur.kind === "cafe" ? "cafe_item" : "alcohol_item", entityId: id, details: { name, ...details } });
    if (Number(cur.price) !== Number(price)) await audit("menu.item.price_change", { price: { from: Number(cur.price), to: price } });
    if (cur.status !== status) await audit("menu.item.status", { status: { from: cur.status, to: status } }); // #66
    return { id, name, price, status };
  },


  /**
   * Take a photo the owner dropped on the menu editor and make it a card.
   *
   * The owner photographs a dish on a phone: 4000x3000, 4MB, portrait as
   * often as not. The till card is 16:10. Left alone, the browser would crop
   * it on the fly and the owner would have no idea which part survived, so
   * the crop happens HERE, once, and the stored file IS the card.
   *
   * `fit: "cover"` with `position: "attention"` lets sharp pick the crop
   * window by where the detail is, rather than blindly taking the middle —
   * on a plate shot off-centre, the middle is tablecloth.
   *
   * EVERY upload is re-encoded to webp. That is not only for size: it means
   * nothing that arrives here is ever served back as the file that was
   * uploaded, so a file that is secretly HTML or SVG cannot become a stored
   * cross-site-scripting payload on the till.
   *
   * The filename carries a hash of the bytes, so replacing a dish's photo
   * writes a NEW file. Menu images are served with a 7-day cache; reusing the
   * name would leave the old photo on the counter screen until it expired.
   */
  async uploadItemImage(body, event) {
    assertManager(event as any);

    const raw = String(body?.data ?? "");
    // data:image/jpeg;base64,xxxx  — or just the base64 payload.
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(raw);
    const declared = m ? m[1].toLowerCase() : "";
    const b64 = m ? m[2] : raw;
    if (!b64) throw new HttpError(422, "invalid-argument", "No image was uploaded");

    let input: Buffer;
    try {
      input = Buffer.from(b64, "base64");
    } catch {
      throw new HttpError(422, "invalid-argument", "That file could not be read as an image");
    }
    if (!input.length) throw new HttpError(422, "invalid-argument", "That file is empty");
    if (input.length > MAX_UPLOAD_BYTES) {
      throw new HttpError(413, "invalid-argument", `That photo is ${(input.length / 1048576).toFixed(1)}MB. Please use one under ${MAX_UPLOAD_BYTES / 1048576}MB.`);
    }
    if (declared && !ACCEPTED_TYPES.has(declared)) {
      throw new HttpError(422, "invalid-argument", "Please upload a JPG, PNG or WEBP photo.");
    }
    /* The file signature first, before sharp sees a single byte. Asking sharp
       for metadata() already PARSES the file with whichever decoder libvips
       picks, so an SVG reached librsvg (CVE-2026-96889 was exactly that) just
       to be told it was not a photo. A JPEG, PNG or WEBP signature also makes
       libvips choose that decoder and no other. */
    if (!photoSignature(input)) {
      throw new HttpError(422, "invalid-argument", "Please upload a JPG, PNG or WEBP photo.");
    }

    /* Decide by the bytes, not the label. With no data: prefix there is no
       declared type at all, and sharp will happily rasterise SVG (and TIFF,
       GIF, HEIF...) — SVG being an XML document handed to a renderer. Only the
       three photo formats the screen asks for get as far as processing. */
    let format: string | undefined;
    try {
      format = (await sharp(input).metadata()).format;
    } catch {
      format = undefined;
    }
    if (!format || !["jpeg", "png", "webp"].includes(format)) {
      throw new HttpError(422, "invalid-argument", "Please upload a JPG, PNG or WEBP photo.");
    }

    // sharp reads the actual bytes, so a .jpg that is really something else
    // fails here rather than on a cashier's screen.
    let out: Buffer;
    try {
      out = await sharp(input, { failOn: "error" })
        .rotate() // honour the phone's EXIF orientation before cropping
        .resize(CARD_WIDTH, CARD_HEIGHT, { fit: "cover", position: "attention", withoutEnlargement: false })
        .webp({ quality: 82 })
        .toBuffer();
    } catch {
      throw new HttpError(422, "invalid-argument", "That file is not a photo we can read. Please upload a JPG, PNG or WEBP.");
    }

    const base = lower(String(body?.name ?? "item").trim())
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "item";
    const stamp = createHash("sha256").update(out).digest("hex").slice(0, 8);
    const file = `${base}-${stamp}.webp`;

    const dir = menuImagesDir();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file), out);

    // The site-root path is what catalog.image_path holds and what every
    // screen renders; see server/index.ts, which serves /assets/ from here.
    return { image_url: `/assets/menu/${file}`, width: CARD_WIDTH, height: CARD_HEIGHT, bytes: out.length };
  },

  async deleteCatalogItem(body, event) {
    const caller = assertManager(event as any);
    const pool = await getPool();
    const id = String(body?.id ?? "");
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    const cur = await pool.query("SELECT name, kind FROM catalog WHERE id=$1", [id]);
    if (!cur.rowCount) throw new HttpError(404, "not-found", "Item not found");
    await pool.query("UPDATE catalog SET status='inactive', updated_at=now() WHERE id=$1", [id]);
    await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "menu.item.delete", entityType: cur.rows[0].kind === "food" ? "food_item" : cur.rows[0].kind === "cafe" ? "cafe_item" : "alcohol_item", entityId: id, details: { name: cur.rows[0].name } });
    return { message: "Item deleted" };
  },
});
