const supabase = require("../config/supabase");
const { columnsExcept, omitKeys, isColumnError } = require("../utils/columnsExcept");
const { notifyQuoteEvent } = require("../utils/notify");
const { toSafeInt } = require("../utils/sanitize");
const { generateNextDocumentNumber } = require("../utils/documentNumberGenerator");
const { suggestDualSize, normalizeSize } = require("../utils/sizing");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { sendMail, apiBaseUrl } = require("../utils/mailer");

let cachedLogoDataUri = null;
function getCompanyLogoDataUri() {
  if (cachedLogoDataUri !== null) return cachedLogoDataUri;
  const candidates = [
    path.resolve(__dirname, "../../frontend/public/images/logimg.jpeg"),
    path.resolve(__dirname, "../../frontend/public/logoimg.jpeg"),
    path.resolve(__dirname, "../../frontend/public/logo.jpeg"),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const b64 = fs.readFileSync(p).toString("base64");
        cachedLogoDataUri = `data:image/jpeg;base64,${b64}`;
        return cachedLogoDataUri;
      }
    } catch (_) {
      // try next candidate
    }
  }
  cachedLogoDataUri = "";
  return cachedLogoDataUri;
}
const { getOwnScope, ids: ownIds, canSeeQuote, canHqApprove } = require("../utils/ownScope");

// Quotes a customer may view through a tokenised proposal link. Before BM approval the copy is
// watermarked NOT APPROVED (PRE_APPROVAL_STATUSES); superseded (Revised) quotes are not shared.
const { PRE_APPROVAL_STATUSES, FINAL_SEND_STATUSES } = require("./quoteWorkflowController");
const SHAREABLE_STATUSES = [
  "Draft", "Pending Branch Approval", "BM Approved",
  "Pending Customer Approval", "Approved", "Revision Requested", "Rejected",
];

// Local helper to generate the next design number
async function generateNextDesignNumberLocal() {
  try {
    const { data, error } = await supabase
      .from("design_numbers")
      .select("code")
      .ilike("code", "DNS-%")
      .order("code", { ascending: false })
      .limit(20);

    if (error) {
      console.error("Error fetching design numbers:", error.message);
      return "DNS-0001";
    }

    let maxNum = 0;
    if (data && data.length > 0) {
      data.forEach((dnRecord) => {
        const dn = dnRecord.code;
        if (dn && dn.startsWith("DNS-")) {
          const numPart = dn.substring(4);
          const num = parseInt(numPart, 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      });
    }

    const nextNum = maxNum + 1;
    const padded = String(nextNum).padStart(4, "0");
    return `DNS-${padded}`;
  } catch (err) {
    console.error("Exception in generateNextDesignNumberLocal:", err.message);
    return "DNS-0001";
  }
}

const variantLocks = new Map();

// Local helper to resolve or auto-create variant design numbers based on product + fabrics + trims combination
async function resolveOrCreateQuotationItemDesignNumber(item, options = {}) {
  const productId =
    item.product_id || (item.size_breakdown && item.size_breakdown.product_id);
  const rawArt = item.art_number || item.size_breakdown?.art_number || "";
  const rawItemName = item.product_name || item.name || item.size_breakdown?.product_name || "";

  console.log("\n=======================================================");
  console.log("[DNS_RESOLVE] ─── Step 1: Processing Item for DNS ───");
  console.log("[DNS_RESOLVE] Received Input Data:", {
    productId,
    art_number: rawArt,
    product_name: rawItemName,
    fabric_id: item.fabric_id || item.size_breakdown?.fabric_id || null,
    attachment_fabric1_id: item.attachment_fabric1_id || item.size_breakdown?.attachment_fabric1_id || null,
    attachment_fabric2_id: item.attachment_fabric2_id || item.size_breakdown?.attachment_fabric2_id || null,
    button_id: item.button_id || item.size_breakdown?.button_id || null,
    thread_id: item.thread_id || item.size_breakdown?.thread_id || null,
    trims_count: Array.isArray(item.trims) ? item.trims.length : (Array.isArray(item.size_breakdown?.trims) ? item.size_breakdown.trims.length : 0),
    dryRun: Boolean(options.dryRun),
  });

  // 1. Resolve normalized fabric selections
  const fabricId =
    item.fabric_id ||
    (item.size_breakdown && item.size_breakdown.fabric_id) ||
    null;
  const att1Id =
    item.attachment_fabric1_id ||
    (item.size_breakdown && item.size_breakdown.attachment_fabric1_id) ||
    null;
  const att2Id =
    item.attachment_fabric2_id ||
    (item.size_breakdown && item.size_breakdown.attachment_fabric2_id) ||
    null;

  const normFabricId =
    fabricId && String(fabricId).trim() !== "" ? String(fabricId).trim() : null;
  const normAtt1Id =
    att1Id && String(att1Id).trim() !== "" ? String(att1Id).trim() : null;
  const normAtt2Id =
    att2Id && String(att2Id).trim() !== "" ? String(att2Id).trim() : null;

  // 2. Resolve normalized trims
  const rawTrims =
    Array.isArray(item.trims) && item.trims.length > 0
      ? item.trims
      : Array.isArray(item.size_breakdown?.trims) &&
        item.size_breakdown.trims.length > 0
        ? item.size_breakdown.trims
        : [];

  let normalizedTrims = rawTrims
    .filter((t) => t && t.trim_id && String(t.trim_id).trim() !== "")
    .map((t) => ({
      trim_id: String(t.trim_id).trim(),
      count: String(
        t.count !== undefined && t.count !== null && t.count !== ""
          ? t.count
          : "1",
      ).trim(),
    }))
    .sort((a, b) => a.trim_id.localeCompare(b.trim_id));

  const buttonId =
    item.button_id ||
    (item.size_breakdown && item.size_breakdown.button_id) ||
    null;
  const threadId =
    item.thread_id ||
    (item.size_breakdown && item.size_breakdown.thread_id) ||
    null;
  const buttonCount =
    item.button_count ||
    (item.size_breakdown && item.size_breakdown.button_count) ||
    0;
  const threadCount =
    item.thread_count ||
    (item.size_breakdown && item.size_breakdown.thread_count) ||
    0;

  const normButtonId =
    buttonId && String(buttonId).trim() !== "" ? String(buttonId).trim() : null;
  const normThreadId =
    threadId && String(threadId).trim() !== "" ? String(threadId).trim() : null;

  if (normalizedTrims.length === 0) {
    if (normButtonId)
      normalizedTrims.push({
        trim_id: normButtonId,
        count: String(buttonCount || "10").trim(),
      });
    if (normThreadId)
      normalizedTrims.push({
        trim_id: normThreadId,
        count: String(threadCount || "1").trim(),
      });
    normalizedTrims.sort((a, b) => a.trim_id.localeCompare(b.trim_id));
  }

  // 3. Product Lookup in Supabase
  let product = null;
  if (productId) {
    const { data: p, error: prodErr } = await supabase
      .from("products")
      .select("*")
      .eq("id", productId)
      .maybeSingle();
    if (!prodErr && p) {
      product = p;
      console.log("[DNS_RESOLVE] Step 2: Product found by productId:", { id: p.id, name: p.name, art: p.art_number });
    } else if (prodErr) {
      console.warn("[DNS_RESOLVE] Step 2: Notice on productId query:", prodErr.message);
    }
  }

  // Fallback to match product by art_number
  if (!product && rawArt) {
    const art = String(rawArt).trim();
    const { data: p, error: artErr } = await supabase
      .from("products")
      .select("*")
      .ilike("art_number", art)
      .maybeSingle();
    if (p) {
      product = p;
      console.log("[DNS_RESOLVE] Step 2: Product matched by ART #:", { id: p.id, name: p.name, art: p.art_number });
    } else if (artErr) {
      console.warn("[DNS_RESOLVE] Step 2: Notice on art_number query:", artErr.message);
    }
  }

  // Fallback to match product by name if available
  if (!product && rawItemName) {
    const pName = String(rawItemName).trim();
    const { data: p } = await supabase
      .from("products")
      .select("*")
      .ilike("name", pName)
      .maybeSingle();
    if (p) {
      product = p;
      console.log("[DNS_RESOLVE] Step 2: Product matched by name:", { id: p.id, name: p.name, art: p.art_number });
    }
  }

  const safeProductId = product?.id
    ? parseInt(product.id, 10)
    : (productId && !isNaN(parseInt(productId, 10)) ? parseInt(productId, 10) : null);
  const artNum = String(rawArt || product?.art_number || "").trim().toUpperCase();
  const resolvedProdName = product?.name || rawItemName || (item.size_breakdown?.product_name) || "Uniform Item";

  // Check if item has any garment/material/product specification
  const hasSpec =
    product ||
    safeProductId ||
    artNum ||
    normFabricId ||
    normAtt1Id ||
    normAtt2Id ||
    normalizedTrims.length > 0 ||
    item.product_name;

  if (!hasSpec) {
    console.log("[DNS_RESOLVE] ℹ️ Item has neither product, art #, fabric, nor trims. Skipping DNS generation.");
    return {
      designNumber:
        item.design_number ||
        (item.size_breakdown && item.size_breakdown.design_number) ||
        null,
      design_number:
        item.design_number ||
        (item.size_breakdown && item.size_breakdown.design_number) ||
        null,
      alreadyExists: false,
    };
  }

  // 4. Build canonical material & trim combination signature
  const combination = {
    product_id: safeProductId,
    product_name: resolvedProdName,
    art_number: artNum || null,
    fabric_id: normFabricId,
    attachment_fabric1_id: normAtt1Id,
    attachment_fabric2_id: normAtt2Id,
    trims: normalizedTrims,
  };
  const signature = JSON.stringify(combination);
  console.log("[DNS_RESOLVE] ─── Step 3: Canonical Recipe Signature ───", signature);

  // Concurrency lock for safe concurrent requests
  const lockKey = `${safeProductId || artNum || "spec"}_${signature}`;
  while (variantLocks.has(lockKey)) {
    await variantLocks.get(lockKey);
  }

  let resolveFn;
  const lockPromise = new Promise((resolve) => {
    resolveFn = resolve;
  });
  variantLocks.set(lockKey, lockPromise);

  try {
    // Step A: Check if this combination already exists in design_numbers table
    console.log("[DNS_RESOLVE] ─── Step 4A: Checking design_numbers table by signature ───");
    try {
      const { data: existingDn, error: dnQueryErr } = await supabase
        .from("design_numbers")
        .select("id, code, art_number")
        .eq("material_combination", signature)
        .maybeSingle();

      if (!dnQueryErr && existingDn && existingDn.code) {
        console.log(`[DNS_RESOLVE] ✅ MATCH FOUND in design_numbers: ${existingDn.code} (ID: ${existingDn.id})`);
        return {
          designNumber: existingDn.code,
          design_number: existingDn.code,
          alreadyExists: true,
          id: existingDn.id,
        };
      }
      if (dnQueryErr) {
        console.log("[DNS_RESOLVE] Notice on design_numbers query:", dnQueryErr.message);
      } else {
        console.log("[DNS_RESOLVE] No existing match found in design_numbers table.");
      }
    } catch (e) {
      console.log("[DNS_RESOLVE] Notice: material_combination column check caught error:", e.message);
    }

    // Step B: Check if an existing variant in product_design_variants matches this combination
    console.log("[DNS_RESOLVE] ─── Step 4B: Checking product_design_variants table ───");
    if (safeProductId) {
      const { data: existingVariants, error: varFetchErr } = await supabase
        .from("product_design_variants")
        .select(
          "id, design_number_id, material_combination, button_id, thread_id",
        )
        .eq("product_id", safeProductId);

      if (!varFetchErr && existingVariants && existingVariants.length > 0) {
        console.log(`[DNS_RESOLVE] Found ${existingVariants.length} existing variant(s) for product ${safeProductId}. Comparing recipes...`);
        const dnIds = existingVariants.map(v => v.design_number_id).filter(Boolean);
        let dnMap = {};
        if (dnIds.length > 0) {
          const { data: dns } = await supabase.from("design_numbers").select("id, code").in("id", dnIds);
          (dns || []).forEach(d => { dnMap[d.id] = d.code; });
        }

        for (const variant of existingVariants) {
          const vCode = dnMap[variant.design_number_id];
          if (!vCode) continue;
          if (variant.material_combination === signature) {
            console.log(`[DNS_RESOLVE] ✅ MATCH FOUND in product_design_variants exact signature: ${vCode}`);
            return {
              designNumber: vCode,
              design_number: vCode,
              alreadyExists: true,
              id: variant.design_number_id,
            };
          }
          try {
            if (variant.material_combination) {
              const parsed = JSON.parse(variant.material_combination);
              const pFab = parsed.fabric_id
                ? String(parsed.fabric_id).trim()
                : null;
              const pAtt1 = parsed.attachment_fabric1_id
                ? String(parsed.attachment_fabric1_id).trim()
                : null;
              const pAtt2 = parsed.attachment_fabric2_id
                ? String(parsed.attachment_fabric2_id).trim()
                : null;
              const pTrims = (parsed.trims || [])
                .map((t) => ({
                  trim_id: String(t.trim_id).trim(),
                  count: String(
                    t.count !== undefined && t.count !== null && t.count !== ""
                      ? t.count
                      : "1",
                  ).trim(),
                }))
                .sort((a, b) => a.trim_id.localeCompare(b.trim_id));

              if (
                pFab === normFabricId &&
                pAtt1 === normAtt1Id &&
                pAtt2 === normAtt2Id &&
                JSON.stringify(pTrims) === JSON.stringify(normalizedTrims)
              ) {
                console.log(`[DNS_RESOLVE] ✅ MATCH FOUND in product_design_variants normalized recipe: ${vCode}`);
                return {
                  designNumber: vCode,
                  design_number: vCode,
                  alreadyExists: true,
                  id: variant.design_number_id,
                };
              }
            }
          } catch (e) {
            // Ignore JSON parse errors for legacy variant records
          }
        }
      } else {
        console.log("[DNS_RESOLVE] No existing variants found for this product in product_design_variants.");
      }
    } else {
      console.log("[DNS_RESOLVE] Skipping product_design_variants check (no safeProductId).");
    }

    // If dryRun requested, return preview without inserting
    if (options.dryRun) {
      console.log("[DNS_RESOLVE] dryRun=true: Combination is new, returning preview 'DNS (Auto)'.");
      return {
        designNumber: null,
        design_number: null,
        previewCode: "DNS (Auto)",
        alreadyExists: false,
      };
    }

    // Step C: Combination does not exist — generate a new DNS code and persist full spec
    console.log("[DNS_RESOLVE] ─── Step 4C: Minting NEW Design Number ───");
    const nextCode = await generateNextDesignNumberLocal();
    console.log(`[DNS_RESOLVE] 🚀 Minting next design code: ${nextCode}`);

    let newDn = null;
    const fullPayload = {
      code: nextCode,
      name: `${resolvedProdName} (${artNum || "Spec"})`,
      description: `Recipe: Main Fabric ${normFabricId || 'N/A'}, Trims: ${normalizedTrims.length}`,
      art_number: artNum || null,
      product_id: safeProductId,
      fabric_id: normFabricId,
      attachment_fabric1_id: normAtt1Id,
      attachment_fabric2_id: normAtt2Id,
      trims: normalizedTrims,
      material_combination: signature,
    };

    console.log("[DNS_RESOLVE] Attempting fullPayload insert into design_numbers:", fullPayload);
    const { data: dnData, error: dnError } = await supabase
      .from("design_numbers")
      .insert([fullPayload])
      .select()
      .single();

    if (dnError) {
      console.warn("⚠️ [DNS_RESOLVE] Notice: fullPayload insert into design_numbers failed:", dnError.message);
      console.warn("⚠️ (If columns do not exist, run inlanduniform/migrations/RUN_DNS_FIX_MIGRATION.sql in Supabase SQL Editor!)");

      // Tier 1: Try insert with basic columns { code, name, description, art_number }
      const tier1Payload = {
        code: nextCode,
        name: `${resolvedProdName} (${artNum || "Spec"})`,
        description: `Recipe: Main Fabric ${normFabricId || 'N/A'}, Trims: ${normalizedTrims.length}`,
        art_number: artNum || null,
      };
      const { data: t1Dn, error: t1Err } = await supabase
        .from("design_numbers")
        .insert([tier1Payload])
        .select()
        .single();

      if (!t1Err && t1Dn) {
        console.log("[DNS_RESOLVE] ✅ Tier 1 insert succeeded:", t1Dn.code);
        newDn = t1Dn;
      } else {
        if (t1Err) console.warn("[DNS_RESOLVE] Tier 1 insert failed:", t1Err.message);
        // Tier 2: Minimal fallback to only { code } (universal across all schemas)
        console.log("[DNS_RESOLVE] Attempting Tier 2 base insert: { code }...");
        const { data: fallbackDn, error: fbError } = await supabase
          .from("design_numbers")
          .insert([{ code: nextCode }])
          .select()
          .single();

        if (fbError) {
          console.error("❌ [DNS_RESOLVE] Critical: Tier 2 base insert failed:", fbError.message);
          throw fbError;
        }
        console.log("[DNS_RESOLVE] ✅ Tier 2 base insert succeeded:", fallbackDn.code);
        newDn = fallbackDn;
      }
    } else {
      console.log(`[DNS_RESOLVE] 🎉 SUCCESS! design_numbers record inserted with ID: ${dnData.id}, Code: ${dnData.code}`);
      newDn = dnData;
    }

    // Step D: Link recipe in product_design_variants table
    console.log("[DNS_RESOLVE] ─── Step 4D: Linking variant in product_design_variants ───");
    if (safeProductId && newDn?.id) {
      try {
        const isUuid = (str) =>
          typeof str === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);

        const variantInsertData = {
          product_id: safeProductId,
          design_number_id: newDn.id,
          button_id: isUuid(normButtonId) ? normButtonId : null,
          thread_id: isUuid(normThreadId) ? normThreadId : null,
          button_count: parseInt(buttonCount, 10) || 0,
          thread_count: parseInt(threadCount, 10) || 0,
          variant_status: "active",
          material_combination: signature,
        };

        const { data: varData, error: varErr } = await supabase
          .from("product_design_variants")
          .insert([variantInsertData])
          .select()
          .maybeSingle();

        if (varErr) {
          console.warn("[DNS_RESOLVE] ⚠️ Notice on product_design_variants insertion:", varErr.message);
        } else {
          console.log("[DNS_RESOLVE] ✅ product_design_variants record successfully linked!", varData?.id || "");
        }
      } catch (varInsertErr) {
        console.warn(
          "[DNS_RESOLVE] ⚠️ Exception during product_design_variants insert:",
          varInsertErr.message,
        );
      }
    } else {
      console.log("[DNS_RESOLVE] ℹ️ safeProductId not present, skipping product_design_variants link.");
    }

    console.log(`[DNS_RESOLVE] 🎯 Final Resolved Design Number: ${nextCode} (New Created: YES)`);
    console.log("=======================================================\n");

    return {
      designNumber: nextCode,
      design_number: nextCode,
      alreadyExists: false,
      id: newDn?.id || null,
    };
  } catch (err) {
    console.error(
      "❌ [DNS_RESOLVE] Error in resolveOrCreateQuotationItemDesignNumber:",
      err.message,
    );
    return {
      designNumber: "DNS-STANDARD",
      design_number: "DNS-STANDARD",
      alreadyExists: false,
    };
  } finally {
    variantLocks.delete(lockKey);
    resolveFn();
  }
}

// Helper to update fabrics latest_sam when a quotation is created or updated
async function updateFabricLatestSAMs(items) {
  if (!items || !Array.isArray(items)) return;
  try {
    const fabricSamMap = new Map();

    for (const item of items) {
      // Main fabric
      const mainFabId =
        item.fabric_id ||
        (item.size_breakdown && item.size_breakdown.fabric_id);
      const mainFabSam =
        item.main_fabric_sam !== undefined
          ? item.main_fabric_sam
          : item.size_breakdown && item.size_breakdown.main_fabric_sam;
      if (
        mainFabId &&
        mainFabSam !== undefined &&
        mainFabSam !== null &&
        mainFabSam !== ""
      ) {
        fabricSamMap.set(mainFabId, parseFloat(mainFabSam));
      }

      // Attachment 1
      const att1FabId =
        item.attachment_fabric1_id ||
        (item.size_breakdown && item.size_breakdown.attachment_fabric1_id);
      const att1FabSam =
        item.attachment_fabric1_sam !== undefined
          ? item.attachment_fabric1_sam
          : item.size_breakdown && item.size_breakdown.attachment_fabric1_sam;
      if (
        att1FabId &&
        att1FabSam !== undefined &&
        att1FabSam !== null &&
        att1FabSam !== ""
      ) {
        fabricSamMap.set(att1FabId, parseFloat(att1FabSam));
      }

      // Attachment 2
      const att2FabId =
        item.attachment_fabric2_id ||
        (item.size_breakdown && item.size_breakdown.attachment_fabric2_id);
      const att2FabSam =
        item.attachment_fabric2_sam !== undefined
          ? item.attachment_fabric2_sam
          : item.size_breakdown && item.size_breakdown.attachment_fabric2_sam;
      if (
        att2FabId &&
        att2FabSam !== undefined &&
        att2FabSam !== null &&
        att2FabSam !== ""
      ) {
        fabricSamMap.set(att2FabId, parseFloat(att2FabSam));
      }

      // Check if there are nested products in set type
      if (
        item.size_breakdown &&
        item.size_breakdown.is_set &&
        Array.isArray(item.size_breakdown.products)
      ) {
        for (const p of item.size_breakdown.products) {
          const pFabId =
            p.fabric_id || (p.size_breakdown && p.size_breakdown.fabric_id);
          const pFabSam =
            p.main_fabric_sam !== undefined
              ? p.main_fabric_sam
              : p.size_breakdown && p.size_breakdown.main_fabric_sam;
          if (
            pFabId &&
            pFabSam !== undefined &&
            pFabSam !== null &&
            pFabSam !== ""
          ) {
            fabricSamMap.set(pFabId, parseFloat(pFabSam));
          }

          const pAtt1FabId =
            p.attachment_fabric1_id ||
            (p.size_breakdown && p.size_breakdown.attachment_fabric1_id);
          const pAtt1FabSam =
            p.attachment_fabric1_sam !== undefined
              ? p.attachment_fabric1_sam
              : p.size_breakdown && p.size_breakdown.attachment_fabric1_sam;
          if (
            pAtt1FabId &&
            pAtt1FabSam !== undefined &&
            pAtt1FabSam !== null &&
            pAtt1FabSam !== ""
          ) {
            fabricSamMap.set(pAtt1FabId, parseFloat(pAtt1FabSam));
          }

          const pAtt2FabId =
            p.attachment_fabric2_id ||
            (p.size_breakdown && p.size_breakdown.attachment_fabric2_id);
          const pAtt2FabSam =
            p.attachment_fabric2_sam !== undefined
              ? p.attachment_fabric2_sam
              : p.size_breakdown && p.size_breakdown.attachment_fabric2_sam;
          if (
            pAtt2FabId &&
            pAtt2FabSam !== undefined &&
            pAtt2FabSam !== null &&
            pAtt2FabSam !== ""
          ) {
            fabricSamMap.set(pAtt2FabId, parseFloat(pAtt2FabSam));
          }
        }
      }
    }

    const fabricUpdates = Array.from(fabricSamMap.entries())
      .filter(([fabricId, latestSamValue]) => fabricId && !isNaN(latestSamValue))
      .map(([fabricId, latestSamValue]) =>
        supabase.from("fabrics").update({ latest_sam: latestSamValue }).eq("id", fabricId)
      );
    if (fabricUpdates.length > 0) {
      await Promise.all(fabricUpdates);
    }
  } catch (err) {
    console.error(
      "Failed to auto-update fabrics latest_sam values from quotation:",
      err.message,
    );
  }
}

// Helper to find or create a Group Design Number based on associated design codes
async function findOrCreateGroupDesignNumber(designCodes) {
  if (!designCodes || !Array.isArray(designCodes)) return null;

  // Filter, trim, uppercase, and get unique design numbers
  const uniqueCodes = [
    ...new Set(
      designCodes
        .map((code) => (code || "").trim())
        .filter((code) => code !== ""),
    ),
  ].sort();

  if (uniqueCodes.length === 0) return null;

  // 1. Ensure all individual design numbers exist in public.design_numbers
  const { data: existingDNs, error: fetchError } = await supabase
    .from("design_numbers")
    .select("*")
    .in("code", uniqueCodes);

  if (fetchError) throw fetchError;

  const existingCodes = existingDNs ? existingDNs.map((dn) => dn.code) : [];
  const missingCodes = uniqueCodes.filter(
    (code) => !existingCodes.includes(code),
  );

  // Insert missing design numbers
  if (missingCodes.length > 0) {
    const insertPayload = missingCodes.map((code) => ({ code }));
    const { error: insertError } = await supabase
      .from("design_numbers")
      .insert(insertPayload);
    if (insertError) throw insertError;
  }

  // Fetch all of them again to get IDs
  const { data: allDNs, error: fetchAllError } = await supabase
    .from("design_numbers")
    .select("id, code")
    .in("code", uniqueCodes);

  if (fetchAllError) throw fetchAllError;

  const dnMap = {};
  allDNs.forEach((dn) => {
    dnMap[dn.code] = dn.id;
  });

  const targetIds = uniqueCodes
    .map((code) => Number(dnMap[code]))
    .sort((a, b) => a - b);

  // 2. Find if an existing Group Design Number matches this exact set of child IDs
  const { data: mappings, error: mapErr } = await supabase
    .from("group_design_mappings")
    .select("parent_id, child_id");

  if (mapErr) throw mapErr;

  const groupMap = {};
  (mappings || []).forEach((m) => {
    if (!groupMap[m.parent_id]) groupMap[m.parent_id] = [];
    groupMap[m.parent_id].push(Number(m.child_id));
  });

  let matchedParentId = null;
  for (const parentId of Object.keys(groupMap)) {
    const childIds = groupMap[parentId].sort((a, b) => a - b);
    if (
      childIds.length === targetIds.length &&
      childIds.every((val, index) => val === targetIds[index])
    ) {
      matchedParentId = Number(parentId);
      break;
    }
  }

  if (matchedParentId !== null) {
    return matchedParentId;
  }

  // 3. Create a new Group Design Number (continuous with DNG- prefix)
  const { data: allDNsList, error: allDNsError } = await supabase
    .from("group_design_numbers")
    .select("code, design_number");

  if (allDNsError) throw allDNsError;

  let maxNum = 0;
  if (allDNsList && allDNsList.length > 0) {
    allDNsList.forEach((dnRecord) => {
      const dn = dnRecord.code || dnRecord.design_number;
      if (dn && dn.startsWith("DNG-")) {
        const numPart = dn.substring(4);
        const num = parseInt(numPart, 10);
        if (!isNaN(num) && num > maxNum) {
          maxNum = num;
        }
      }
    });
  }

  const nextNum = maxNum + 1;
  const nextCode = `DNG-${String(nextNum).padStart(4, "0")}`;

  // Insert new GDN record with both code and design_number populated to satisfy not-null constraints
  const { data: newGDN, error: newGDNError } = await supabase
    .from("group_design_numbers")
    .insert([
      {
        code: nextCode,
        design_number: nextCode,
        name: nextCode,
      },
    ])
    .select()
    .single();

  if (newGDNError) throw newGDNError;

  // Insert mappings
  const mappingsToInsert = targetIds.map((childId) => ({
    parent_id: newGDN.id,
    child_id: childId,
  }));

  const { error: mapInsertError } = await supabase
    .from("group_design_mappings")
    .insert(mappingsToInsert);

  if (mapInsertError) throw mapInsertError;

  return newGDN.id;
}

// 1. List all quotations (with orders join and branch isolation)
exports.listQuotations = async (req, res) => {
  try {
    const isAdmin =
      req.user?.role === "Admin" ||
      req.user?.role === "Super Admin" ||
      req.user?.role === "SuperAdmin" ||
      (req.user?.role || "").toLowerCase() === "corporate" ||
      (req.user?.permissions || []).includes("all");
    const userBranchId = req.user?.branchId;
    const userOrgId = req.user?.organizationId;
    const userRole = (req.user?.role || "").toLowerCase();

    // If caller is an individual entity / student, they should not view wholesale commercial quotations
    if (
      userRole === "entity" ||
      userRole === "student" ||
      userRole === "member" ||
      req.user?.memberId
    ) {
      return res.json([]);
    }

    // Salespeople (Marketing / Sales Executive): only quotes they created/submitted or for their customers
    const own = await getOwnScope(req);
    if (own && own.quoteIds.size === 0) return res.json([]);

    // This branch's quotations: the quote's own branch, plus quotes with no branch
    // (e.g. created or revised by HQ/Admin) whose customer belongs to this branch.
    let branchFilter = null;
    if (!userOrgId && !isAdmin && userBranchId) {
      const { data: branchOrgs, error: oErr } = await supabase
        .from("organizations")
        .select("id")
        .eq("branch_id", userBranchId);
      if (oErr) throw oErr;
      const orgIds = (branchOrgs || []).map((o) => o.id);
      branchFilter = orgIds.length
        ? `branch_id.eq.${userBranchId},and(branch_id.is.null,organization_id.in.(${orgIds.join(",")}))`
        : `branch_id.eq.${userBranchId}`;
    }

    // The list leaves out pdf_html (the stored proposal HTML); no list view reads it,
    // and the share PDF / approval flows load the single quote instead.
    const LIST_EXCLUDE = ["pdf_html"];
    const runList = (cols) => {
      let query = supabase
        .from("quotations")
        .select(
          `${cols}, organizations(*, relationship_manager:employees!organizations_relationship_manager_id_fkey(id, full_name, employee_id)), group_design_number:group_design_numbers(code), orders(id, order_no, status, branch_id)`,
        )
        .order("created_at", { ascending: false });
      if (own) query = query.in("id", ownIds(own.quoteIds));
      if (userOrgId) return query.eq("organization_id", userOrgId); // strictly this organization's quotations
      if (branchFilter) return query.or(branchFilter);
      return query;
    };
    let r = await runList(columnsExcept("quotations", LIST_EXCLUDE));
    if (r.error && isColumnError(r.error)) r = await runList("*");
    if (r.error) throw r.error;
    const data = omitKeys(r.data, LIST_EXCLUDE);
    const enrichedQuotes = (data || []).map((q) => {
      let fv = Number(q.final_quote_value) || 0;
      if (fv === 0) {
        const preTax = Number(q.metrics_summary?.pre_tax_subtotal) || Number(q.estimated_expenses) || 0;
        const gstPercent = Number(q.metrics_summary?.gst_percent) || 0;
        const taxAmount = q.metrics_summary?.tax_amount !== undefined
          ? Number(q.metrics_summary.tax_amount)
          : (preTax * (gstPercent / 100));
        fv = Number((preTax + taxAmount).toFixed(2));
      }
      return {
        ...q,
        final_quote_value: fv,
        estimated_expenses:
          q.estimated_expenses !== undefined && q.estimated_expenses !== null
            ? q.estimated_expenses
            : q.metrics_summary?.estimated_expenses || 0,
      };
    });
    res.json(enrichedQuotes);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// 2. Get details of a single quotation with its items
exports.getQuotationDetails = async (req, res) => {
  try {
    const { id } = req.params;

    // Fetch the quotation header (support both numeric ID and quotation_no)
    let query = supabase
      .from("quotations")
      .select(
        "*, organizations(*, relationship_manager:employees!organizations_relationship_manager_id_fkey(id, full_name, employee_id)), group_design_number:group_design_numbers(code)",
      );
    if (/^\d+$/.test(String(id).trim())) {
      query = query.eq("id", parseInt(id, 10));
    } else {
      query = query.eq("quotation_no", String(id).trim());
    }
    const { data: quotation, error: quoteError } = await query.single();

    if (quoteError) throw quoteError;
    if (!quotation) {
      return res.status(404).json({ error: "Quotation not found" });
    }

    const userOrgId = req.user?.organizationId;
    const userRole = (req.user?.role || "").toLowerCase();

    if (
      userRole === "entity" ||
      userRole === "student" ||
      userRole === "member" ||
      req.user?.memberId
    ) {
      return res
        .status(403)
        .json({
          error:
            "Access Denied: Entity members cannot view wholesale quotations",
        });
    }

    if (userOrgId && String(quotation.organization_id) !== String(userOrgId)) {
      return res
        .status(403)
        .json({
          error:
            "Access Denied: You cannot view another organization's quotation",
        });
    }

    if (!(await canSeeQuote(req, quotation))) {
      return res.status(403).json({ error: "Access Denied: this quotation is not yours" });
    }

    // Fetch all items within this quotation using quotation.id
    const quoteNumericId = quotation.id;
    const { data: rawItems, error: itemsError } = await supabase
      .from("quotation_items")
      .select("*")
      .eq("quotation_id", quoteNumericId);

    if (itemsError) throw itemsError;
    let items = rawItems || [];

    // Hydrate items if size_breakdown or costs were stored in notes
    items = (items || []).map((it) => {
      if (
        (!it.size_breakdown || Object.keys(it.size_breakdown).length === 0) &&
        it.notes &&
        typeof it.notes === "string" &&
        it.notes.startsWith("{")
      ) {
        try {
          it.size_breakdown = JSON.parse(it.notes);
        } catch (e) { }
      }
      if (it.size_breakdown) {
        if (
          (it.fabric_cost_per_item === undefined ||
            it.fabric_cost_per_item === null) &&
          it.size_breakdown.fabric_cost_per_item !== undefined
        ) {
          it.fabric_cost_per_item = it.size_breakdown.fabric_cost_per_item;
        }
        if (
          (it.accessories_cost_per_item === undefined ||
            it.accessories_cost_per_item === null) &&
          it.size_breakdown.accessories_cost_per_item !== undefined
        ) {
          it.accessories_cost_per_item =
            it.size_breakdown.accessories_cost_per_item;
        }
        if (
          (it.labor_cost_per_item === undefined ||
            it.labor_cost_per_item === null) &&
          it.size_breakdown.labor_cost_per_item !== undefined
        ) {
          it.labor_cost_per_item = it.size_breakdown.labor_cost_per_item;
        }
      }
      return it;
    });

    const enrichedItems = await enrichQuotationItemsWithDesignNumbers(items);

    let resolvedFinalQuoteValue = Number(quotation.final_quote_value) || 0;
    if (resolvedFinalQuoteValue === 0) {
      const preTax = Number(quotation.metrics_summary?.pre_tax_subtotal) || Number(quotation.estimated_expenses) || 0;
      const gstPercent = Number(quotation.metrics_summary?.gst_percent) || 0;
      const taxAmount = quotation.metrics_summary?.tax_amount !== undefined
        ? Number(quotation.metrics_summary.tax_amount)
        : (preTax * (gstPercent / 100));
      resolvedFinalQuoteValue = Number((preTax + taxAmount).toFixed(2));

      // Asynchronously heal the database record so it is permanently updated
      if (resolvedFinalQuoteValue > 0) {
        supabase
          .from("quotations")
          .update({ final_quote_value: resolvedFinalQuoteValue })
          .eq("id", id)
          .then(() => { })
          .catch((e) => console.warn("Failed to auto-heal quotation final_quote_value:", e.message));
      }
    }

    res.json({
      ...quotation,
      final_quote_value: resolvedFinalQuoteValue,
      estimated_expenses:
        quotation.estimated_expenses !== undefined &&
          quotation.estimated_expenses !== null
          ? quotation.estimated_expenses
          : quotation.metrics_summary?.estimated_expenses || 0,
      items: enrichedItems || [],
      quotation_items: enrichedItems || [],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Helper to resolve actual design codes (DN-XXXX) for product IDs or explicit design number descriptions
async function resolveDesignCodes(items) {
  const productIds = [];
  const explicitDesignCodes = [];

  (items || []).forEach((item) => {
    const pId =
      item.product_id ||
      (item.size_breakdown && item.size_breakdown.product_id);
    if (pId) {
      productIds.push(pId);
    }
    const dNum =
      item.design_number ||
      (item.size_breakdown && item.size_breakdown.design_number);
    if (dNum) {
      explicitDesignCodes.push(dNum);
    }
  });

  let productDesignCodes = [];
  if (productIds.length > 0) {
    const { data: prods, error: prodsErr } = await supabase
      .from("products")
      .select("id, design_number_id")
      .in("id", productIds);

    if (!prodsErr && prods) {
      const dnIds = prods.map((p) => p.design_number_id).filter(Boolean);
      if (dnIds.length > 0) {
        const { data: dns } = await supabase
          .from("design_numbers")
          .select("code")
          .in("id", dnIds);
        productDesignCodes = (dns || []).map((d) => d.code).filter(Boolean);
      }
    }
  }

  const combinedCodes = [
    ...new Set([...productDesignCodes, ...explicitDesignCodes]),
  ].filter((code) => {
    const clean = (code || "").trim();
    return clean.startsWith("DN-") || clean.startsWith("DNS-");
  });

  return combinedCodes.length > 0
    ? combinedCodes
    : explicitDesignCodes.filter(Boolean);
}

// Helper to enrich quotation items with product design numbers, product names, and art numbers
async function enrichQuotationItemsWithDesignNumbers(items) {
  if (!items || items.length === 0) return items;

  const productIds = items
    .map((it) => it.product_id || it.size_breakdown?.product_id)
    .filter(Boolean);

  if (productIds.length > 0) {
    const { data: prods } = await supabase
      .from("products")
      .select("id, name, art_number, gender, design_number_id, product_type_id, product_types(name)")
      .in("id", productIds);

    if (prods) {
      const dnIds = prods.map((p) => p.design_number_id).filter(Boolean);
      let dnMap = {};
      if (dnIds.length > 0) {
        const { data: dns } = await supabase
          .from("design_numbers")
          .select("id, code")
          .in("id", dnIds);
        (dns || []).forEach((d) => {
          dnMap[d.id] = d.code;
        });
      }

      const prodMap = {};
      prods.forEach((p) => {
        prodMap[String(p.id)] = {
          ...p,
          design_numbers: p.design_number_id && dnMap[p.design_number_id] ? { code: dnMap[p.design_number_id] } : null,
        };
      });
      items.forEach((it) => {
        const pId = it.product_id || it.size_breakdown?.product_id;
        if (pId && prodMap[String(pId)]) {
          const matched = prodMap[String(pId)];
          if (!it.size_breakdown) it.size_breakdown = {};
          if (matched.design_numbers?.code) {
            it.size_breakdown.product_design_number =
              matched.design_numbers.code;
            it.design_number = it.design_number || matched.design_numbers.code;
          }
          if (matched.name) {
            it.product_name = it.product_name || matched.name;
            it.size_breakdown.product_name = it.size_breakdown.product_name || matched.name;
          }
          if (matched.art_number) {
            it.art_number = it.art_number || matched.art_number;
            it.size_breakdown.art_number = it.size_breakdown.art_number || matched.art_number;
          }
          if (matched.gender) {
            it.gender = it.gender || matched.gender;
            it.size_breakdown.gender = it.size_breakdown.gender || matched.gender;
          }
          if (matched.product_types?.name) {
            it.product_type_name = it.product_type_name || matched.product_types.name;
            if (!it.product_types) it.product_types = { name: matched.product_types.name };
          }
        }
      });
    }
  }

  // Fallback checks from size_breakdown and notes for all items
  items.forEach((it) => {
    if (!it.art_number && it.size_breakdown?.art_number) {
      it.art_number = it.size_breakdown.art_number;
    }
    if (!it.gender && it.size_breakdown?.gender) {
      it.gender = it.size_breakdown.gender;
    }
    if (!it.product_name && (it.manual_item_name || it.size_breakdown?.product_name)) {
      it.product_name = it.manual_item_name || it.size_breakdown?.product_name;
    }
    if (!it.design_number && (it.size_breakdown?.design_number || it.size_breakdown?.product_design_number)) {
      it.design_number = it.size_breakdown?.design_number || it.size_breakdown?.product_design_number;
    }
  });

  // Resolve product_types by product_type_id if missing
  const typeIds = items
    .map((it) => it.product_type_id || it.size_breakdown?.product_type_id)
    .filter(Boolean);
  if (typeIds.length > 0) {
    const { data: types } = await supabase
      .from("product_types")
      .select("id, name")
      .in("id", typeIds);
    if (types) {
      const typeMap = {};
      types.forEach((t) => {
        typeMap[String(t.id)] = t.name;
      });
      items.forEach((it) => {
        const tId = it.product_type_id || it.size_breakdown?.product_type_id;
        if (tId && typeMap[String(tId)]) {
          it.product_type_name = it.product_type_name || typeMap[String(tId)];
          if (!it.product_types) it.product_types = { name: typeMap[String(tId)] };
        }
      });
    }
  }

  return items;
}

// Helper to extract design codes (including nested ones for set type) and resolve/create group design number
// Design numbers for every line (and products inside sets):
//  1) look up all of them at once, read-only (dryRun) - existing combinations are the common case
//  2) create the genuinely new combinations one at a time, so new DNS-#### codes never collide
// Returns true if any line reused an existing design number.
async function resolveDesignNumbersForItems(items) {
  const targets = [];
  for (const item of items || []) {
    if (item.size_breakdown && item.size_breakdown.is_set && Array.isArray(item.size_breakdown.products)) {
      item.size_breakdown.products.forEach((p) => targets.push({ obj: p, child: true }));
    } else {
      targets.push({ obj: item, child: false });
    }
  }
  let anyExisting = false;
  const apply = (t, r) => {
    if (!r || !r.designNumber) return;
    if (t.child) {
      t.obj.design_number = r.designNumber;
      t.obj.product_design_number = r.designNumber;
    } else {
      t.obj.design_number = r.designNumber;
      if (!t.obj.size_breakdown) t.obj.size_breakdown = {};
      t.obj.size_breakdown.design_number = r.designNumber;
    }
    if (r.alreadyExists) anyExisting = true;
  };

  const previews = await Promise.all(
    targets.map((t) => resolveOrCreateQuotationItemDesignNumber(t.obj, { dryRun: true }).catch(() => null))
  );
  const toCreate = [];
  targets.forEach((t, i) => {
    const p = previews[i];
    // Found an existing design number (a lookup error falls through to the normal path)
    if (p && p.alreadyExists && p.designNumber && p.designNumber !== "DNS-STANDARD") apply(t, p);
    else toCreate.push(t);
  });
  for (const t of toCreate) {
    apply(t, await resolveOrCreateQuotationItemDesignNumber(t.obj));
  }
  return anyExisting;
}

async function resolveGroupDesignNumberForQuotation(
  items,
  metrics_summary,
  existingGroupDesignNumberId = null,
) {
  const designCodes = [];
  for (const item of items) {
    const rootCode =
      item.design_number ||
      (item.size_breakdown && item.size_breakdown.design_number);
    if (
      rootCode &&
      (rootCode.startsWith("DNS-") || rootCode.startsWith("DN-"))
    ) {
      designCodes.push(rootCode);
    }
    // Extract design codes from nested products in Set Types
    if (
      item.size_breakdown &&
      item.size_breakdown.is_set &&
      Array.isArray(item.size_breakdown.products)
    ) {
      for (const p of item.size_breakdown.products) {
        const childCode = p.product_design_number || p.design_number;
        if (
          childCode &&
          (childCode.startsWith("DNS-") || childCode.startsWith("DN-"))
        ) {
          designCodes.push(childCode);
        }
      }
    }
  }
  const uniqueDesignCodes = [...new Set(designCodes)];

  if (uniqueDesignCodes.length === 0) {
    // If there is an existing Group Design Number, preserve it!
    if (existingGroupDesignNumberId) {
      return existingGroupDesignNumberId;
    }

    // Otherwise, generate a new continuous DNG-XXXX group design number
    try {
      const { data: allDNsList } = await supabase
        .from("group_design_numbers")
        .select("code, design_number");
      let maxNum = 0;
      if (allDNsList && allDNsList.length > 0) {
        allDNsList.forEach((dnRecord) => {
          const dn = dnRecord.code || dnRecord.design_number;
          if (dn && dn.startsWith("DNG-")) {
            const numPart = dn.substring(4);
            const num = parseInt(numPart, 10);
            if (!isNaN(num) && num > maxNum) {
              maxNum = num;
            }
          }
        });
      }
      const nextNum = maxNum + 1;
      const nextCode = `DNG-${String(nextNum).padStart(4, "0")}`;
      const { data: newGDN, error: fallbackGdnError } = await supabase
        .from("group_design_numbers")
        .insert([
          {
            code: nextCode,
            design_number: nextCode,
            name: nextCode,
          },
        ])
        .select()
        .single();
      if (fallbackGdnError) {
        console.error(
          "Error inserting fallback group design number:",
          fallbackGdnError.message,
        );
      }
      if (newGDN) {
        return newGDN.id;
      }
    } catch (err) {
      console.error(
        "Error generating fallback group design number:",
        err.message,
      );
    }
    return null;
  }

  return await findOrCreateGroupDesignNumber(uniqueDesignCodes);
}

// 3. Create a new quotation and its items
exports.createQuotation = async (req, res) => {
  try {
    const {
      quotation_no,
      title,
      organization_id,
      estimated_expenses,
      total_estimated_time,
      production_days_estimate,
      expected_delivery_date,
      profit_margin_percent,
      final_quote_value,
      metrics_summary,
      items, // Array of items
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: "Quotation title is required" });
    }
    if (!organization_id) {
      return res
        .status(400)
        .json({ error: "Organization (customer) is required" });
    }
    if (!items || !items.length) {
      return res
        .status(400)
        .json({ error: "At least one product item is required" });
    }

    // Resolve or auto-create variant design numbers for each configured item (including nested products inside sets)
    console.log(`\n================== [CREATE QUOTATION START] ==================`);
    console.log(`[CREATE QUOTATION] Received ${items.length} item(s) to process for organization ${organization_id}`);
    // Quote number and branch don't depend on the items: work them out while design numbers resolve.
    // Branch the quote belongs to (drives which BM sees and approves it):
    // a revision keeps its original's branch; otherwise the creator's branch, else the customer's.
    const branchPromise = (async () => {
      const [parentRes, orgRes] = await Promise.all([
        metrics_summary?.revised_from_id
          ? supabase.from("quotations").select("branch_id").eq("id", metrics_summary.revised_from_id).maybeSingle()
          : Promise.resolve({ data: null }),
        organization_id && !req.user?.branchId
          ? supabase.from("organizations").select("branch_id").eq("id", organization_id).maybeSingle()
          : Promise.resolve({ data: null }),
      ]);
      return parentRes.data?.branch_id || req.user?.branchId || orgRes.data?.branch_id || null;
    })();

    const quoteNoPromise = (async () => {
      if (quotation_no && quotation_no.trim()) {
        return quotation_no.trim();
      }
      // If this is a revision and no quotation_no was passed, compute next revision in the /02 series
      if (metrics_summary?.revised_from_id) {
        const { data: parentQ } = await supabase
          .from("quotations")
          .select("quotation_no")
          .eq("id", metrics_summary.revised_from_id)
          .maybeSingle();

        if (parentQ && parentQ.quotation_no) {
          const parentNo = parentQ.quotation_no.trim();
          const slashRevMatch = parentNo.match(/^(.*)\/(\d{2})$/);
          const legacyRMatch = parentNo.match(/^(.*)-R(\d+)$/i);
          let basePrefix = parentNo;
          let nextRevNum = 2;

          if (slashRevMatch) {
            basePrefix = slashRevMatch[1];
            nextRevNum = parseInt(slashRevMatch[2], 10) + 1;
          } else if (legacyRMatch) {
            basePrefix = legacyRMatch[1];
            nextRevNum = parseInt(legacyRMatch[2], 10) + 1;
          }

          return `${basePrefix}/${String(nextRevNum).padStart(2, '0')}`;
        }
      }

      // Number the quote under the same branch it is saved under, so the branch number in
      // QTnn-... always matches the quote's branch (an admin with no branch used to get 00).
      const quoteBranch = await branchPromise;
      return generateNextDocumentNumber(supabase, {
        prefix: 'QT',
        table: 'quotations',
        column: 'quotation_no',
        branch: quoteBranch || null,
        date: new Date()
      });
    })();

    const anyDesignNumberAlreadyExists = await resolveDesignNumbersForItems(items);
    console.log(`[CREATE QUOTATION] Design numbers resolved for ${items.length} item(s)`);

    // Find or create group design number (with smart nested resolve and auto-fallback generation)
    const [groupDesignNumberId, finalQuotationNo, quoteBranchId] = await Promise.all([
      resolveGroupDesignNumberForQuotation(items, metrics_summary),
      quoteNoPromise,
      branchPromise,
    ]);

    // Calculate or resolve final_quote_value
    let resolvedFinalQuoteValue = Number(final_quote_value) || 0;
    if (!resolvedFinalQuoteValue) {
      const preTax = Number(metrics_summary?.pre_tax_subtotal) || Number(estimated_expenses) || 0;
      const gstPercent = Number(metrics_summary?.gst_percent) || 0;
      const taxAmount = metrics_summary?.tax_amount !== undefined
        ? Number(metrics_summary.tax_amount)
        : (preTax * (gstPercent / 100));
      resolvedFinalQuoteValue = Number((preTax + taxAmount).toFixed(2));
    }


    // Insert the quotation header (with fallback if estimated_expenses column is missing from schema cache)
    const quoteInsertPayload = {
      quotation_no: finalQuotationNo,
      title: title.trim(),
      organization_id,
      branch_id: quoteBranchId,
      estimated_expenses: estimated_expenses || 0,
      total_estimated_time: total_estimated_time || "",
      production_days_estimate: production_days_estimate || 0,
      expected_delivery_date: expected_delivery_date || null,
      profit_margin_percent: profit_margin_percent || 0,
      final_quote_value: resolvedFinalQuoteValue,
      status: "Draft",
      metrics_summary: {
        ...(metrics_summary || {}),
        // Who generated this quote (shown on the quote card in the lead pipeline timeline)
        created_by_id: req.user?.id || null,
        created_by_name: req.user?.fullName || req.user?.full_name || null,
        created_by_designation: req.user?.designation || req.user?.role || null,
        created_by_department: req.user?.department || null,
        submitted_to_bm: false,
        submitted_to_bm_at: null,
        needs_revision: false,
        bm_approved: false,
        submitted_to_ops: false,
        estimated_expenses: estimated_expenses || 0,
      },
      group_design_number_id: groupDesignNumberId,
    };

    let { data: quote, error: quoteError } = await supabase
      .from("quotations")
      .insert([quoteInsertPayload])
      .select()
      .single();

    if (
      quoteError &&
      (quoteError.message?.includes("estimated_expenses") ||
        quoteError.details?.includes("estimated_expenses") ||
        quoteError.code === "PGRST204")
    ) {
      console.warn(
        "⚠️ [QUOTATION] estimated_expenses column missing in quotations schema cache, retrying insert without column...",
      );
      const fallbackPayload = { ...quoteInsertPayload };
      delete fallbackPayload.estimated_expenses;
      const retryRes = await supabase
        .from("quotations")
        .insert([fallbackPayload])
        .select()
        .single();
      quote = retryRes.data;
      quoteError = retryRes.error;
    }

    if (quoteError) {
      if (quoteError.code === "23505") {
        return res
          .status(400)
          .json({ error: "Quotation number already exists" });
      }
      throw quoteError;
    }

    // Format items with quotation ID
    const itemsToInsert = items.map((item) => {
      const breakdown = {
        ...(item.size_breakdown || {}),
        product_id:
          item.product_id ||
          (item.size_breakdown && item.size_breakdown.product_id) ||
          null,
        product_name:
          item.product_name ||
          item.name ||
          (item.size_breakdown && item.size_breakdown.product_name) ||
          null,
        art_number:
          item.art_number ||
          (item.size_breakdown && item.size_breakdown.art_number) ||
          null,
        fabric_id:
          item.fabric_id ||
          (item.size_breakdown && item.size_breakdown.fabric_id) ||
          null,
        main_fabric_meters:
          item.main_fabric_meters !== undefined
            ? item.main_fabric_meters
            : (item.size_breakdown && item.size_breakdown.main_fabric_meters) ||
            null,
        attachment_fabric1_id:
          item.attachment_fabric1_id ||
          (item.size_breakdown && item.size_breakdown.attachment_fabric1_id) ||
          null,
        attachment_fabric1_meters:
          item.attachment_fabric1_meters !== undefined
            ? item.attachment_fabric1_meters
            : (item.size_breakdown &&
              item.size_breakdown.attachment_fabric1_meters) ||
            null,
        attachment_fabric2_id:
          item.attachment_fabric2_id ||
          (item.size_breakdown && item.size_breakdown.attachment_fabric2_id) ||
          null,
        attachment_fabric2_meters:
          item.attachment_fabric2_meters !== undefined
            ? item.attachment_fabric2_meters
            : (item.size_breakdown &&
              item.size_breakdown.attachment_fabric2_meters) ||
            null,
        trims:
          item.trims ||
          (item.size_breakdown && item.size_breakdown.trims) ||
          [],
        button_id:
          item.button_id ||
          (item.size_breakdown && item.size_breakdown.button_id) ||
          null,
        thread_id:
          item.thread_id ||
          (item.size_breakdown && item.size_breakdown.thread_id) ||
          null,
        sam_value:
          item.sam_value !== undefined
            ? item.sam_value
            : (item.size_breakdown && item.size_breakdown.sam_value) || null,
        design_number:
          item.design_number ||
          (item.size_breakdown && item.size_breakdown.design_number) ||
          null,
        is_manual:
          item.is_manual !== undefined
            ? item.is_manual
            : item.size_breakdown && item.size_breakdown.is_manual !== undefined
              ? item.size_breakdown.is_manual
              : false,
        fabric_cost_per_item: item.fabric_cost_per_item || 0,
        accessories_cost_per_item: item.accessories_cost_per_item || 0,
        labor_cost_per_item: item.labor_cost_per_item || 0,
      };

      return {
        quotation_id: quote.id,
        product_type_id: item.product_type_id || null,
        quantity: item.quantity || 1,
        unit_price: item.unit_price || 0,
        total_price: item.total_price || 0,
        size_breakdown: breakdown,
        fabric_cost_per_item: item.fabric_cost_per_item || 0,
        accessories_cost_per_item: item.accessories_cost_per_item || 0,
        labor_cost_per_item: item.labor_cost_per_item || 0,
        is_manual: item.is_manual !== undefined ? item.is_manual : false,
        manual_item_name:
          item.product_name || item.name || item.manual_item_name || null,
        notes: JSON.stringify(breakdown),
      };
    });

    // Insert quotation items with robust multi-tier fallback for schema cache / column differences
    let itemsError = null;
    const initialRes = await supabase
      .from("quotation_items")
      .insert(itemsToInsert);

    if (initialRes.error) {
      console.warn(
        "Initial quotation_items insert failed:",
        initialRes.error.message,
      );
      // Tier 1: Try without separate cost columns and product_type_id (costs & product info are embedded in size_breakdown & notes)
      const isIntQtyError = String(initialRes.error.message || "").includes("invalid input syntax for type integer");
      const tier1Items = itemsToInsert.map((it) => {
        const {
          product_type_id,
          fabric_cost_per_item,
          accessories_cost_per_item,
          labor_cost_per_item,
          ...rest
        } = it;
        if (isIntQtyError && rest.quantity !== undefined) {
          const exactQty = Number(rest.quantity || 1);
          const nextBreakdown = { ...(rest.size_breakdown || {}), decimal_quantity: exactQty };
          rest.size_breakdown = nextBreakdown;
          rest.notes = JSON.stringify(nextBreakdown);
          rest.quantity = Math.max(1, Math.round(exactQty));
        }
        return rest;
      });
      const t1Res = await supabase.from("quotation_items").insert(tier1Items);
      if (!t1Res.error) {
        itemsError = null;
      } else {
        console.warn(
          "Tier 1 quotation_items insert failed:",
          t1Res.error.message,
        );
        // Tier 2: Try with size_breakdown + basic fields
        const tier2Items = itemsToInsert.map((it) => ({
          quotation_id: it.quotation_id,
          quantity: it.quantity,
          unit_price: it.unit_price,
          total_price: it.total_price,
          size_breakdown: it.size_breakdown,
          notes: it.notes,
          is_manual: it.is_manual,
          manual_item_name: it.manual_item_name,
        }));
        const t2Res = await supabase.from("quotation_items").insert(tier2Items);
        if (!t2Res.error) {
          itemsError = null;
        } else {
          // Tier 3: Absolute minimal fields
          const tier3Items = itemsToInsert.map((it) => ({
            quotation_id: it.quotation_id,
            quantity: it.quantity,
            unit_price: it.unit_price,
            total_price: it.total_price,
            notes: it.notes,
            is_manual: it.is_manual,
            manual_item_name: it.manual_item_name,
          }));
          const t3Res = await supabase.from("quotation_items").insert(tier3Items);
          itemsError = t3Res.error || null;
        }
      }
    } else {
      itemsError = null;
    }

    if (itemsError) {
      // Roll back quotation header if item insert fails
      await supabase.from("quotations").delete().eq("id", quote.id);
      throw itemsError;
    }

    // After the quote and its lines are saved, these steps are independent: run them together
    const isRevision = Boolean(metrics_summary?.is_revision || metrics_summary?.revised_from_id);
    const parentQuoteNo = metrics_summary?.revised_from_quotation_no || (metrics_summary?.revised_from_id ? `QT-${metrics_summary.revised_from_id}` : '');

    const fabricSamStep = updateFabricLatestSAMs(items);

    const markSetFabricDraftsStep = (async () => {
      try {
        const draftIds = new Set();
        if (Array.isArray(metrics_summary?.set_fabric_draft_ids)) {
          metrics_summary.set_fabric_draft_ids.forEach((did) => {
            if (did) draftIds.add(Number(did));
          });
        }
        for (const it of items || []) {
          const ids = it?.size_breakdown?.set_fabric_draft_ids;
          if (Array.isArray(ids)) {
            ids.forEach((did) => {
              if (did) draftIds.add(Number(did));
            });
          }
        }
        const idList = Array.from(draftIds).filter((n) => !Number.isNaN(n) && n > 0);
        if (idList.length > 0) {
          await supabase
            .from("department_set_fabric_drafts")
            .update({
              status: "Converted",
              quotation_id: quote.id,
              updated_at: new Date().toISOString(),
            })
            .in("id", idList);
        }
      } catch (sfErr) {
        console.warn("Could not mark set fabric drafts as Converted:", sfErr.message);
      }
    })();

    const auditStep = (async () => {
      try {
        const { logAction } = require("../utils/logger");
        await logAction(req.user.id, "CREATE", "quotation", quote.id, {
          quotation_no: quote.quotation_no,
          final_quote_value: quote.final_quote_value,
        });
      } catch (logErr) {
        console.error("Logging failed:", logErr.message);
      }
    })();

    // A revision supersedes its original (whether or not the customer has a lead)
    const parentStep = (async () => {
      if (!metrics_summary?.revised_from_id) return;
      try {
        const { data: parentQ } = await supabase
          .from('quotations')
          .select('id, quotation_no, metrics_summary')
          .eq('id', metrics_summary.revised_from_id)
          .maybeSingle();
        if (parentQ) {
          await supabase
            .from('quotations')
            .update({
              status: 'Revised',
              metrics_summary: {
                ...(parentQ.metrics_summary || {}),
                revised_to_id: quote.id,
                revised_to_quotation_no: quote.quotation_no,
                revised_at: new Date().toISOString()
              }
            })
            .eq('id', parentQ.id);
        }
      } catch (parentUpdErr) {
        console.warn("Could not mark parent quotation as Revised:", parentUpdErr.message);
      }
    })();

    // Automatically advance linked lead in Sales Pipeline to 'Quotations' and log the quote on it
    const leadStep = (async () => {
      if (!organization_id) return;
      let { data: leads } = await supabase
        .from("leads")
        .select("id, status, remarks, name, organization_id")
        .eq("organization_id", organization_id);

      if (!leads || leads.length === 0) {
        const { data: org } = await supabase
          .from("organizations")
          .select("name")
          .eq("id", organization_id)
          .maybeSingle();

        if (org && org.name) {
          const { data: matchedLeads } = await supabase
            .from("leads")
            .select("id, status, remarks, name, organization_id")
            .ilike("name", org.name.trim());
          leads = matchedLeads;
        }
      }

      if ((!leads || leads.length === 0) && (req.body.lead_id || quote.lead_id)) {
        const targetLeadId = req.body.lead_id || quote.lead_id;
        const { data: leadById } = await supabase
          .from("leads")
          .select("id, status, remarks, name, organization_id")
          .eq("id", targetLeadId);
        if (leadById && leadById.length > 0) leads = leadById;
      }

      // Won deals stay won; a new quote advances only open entries (e.g. a returning-customer feed)
      leads = (leads || []).filter(l => !['SO Converted Deals', 'Converted'].includes(l.status));
      if (leads.length === 0) return;

      const now = new Date();
      const dateStr = now.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
      const timeStr = now.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
      const isDraftQuote = (quote.status || 'Draft') === 'Draft';
      const activityText = isRevision
        ? `Revised Quotation #${quote.quotation_no || quote.id} generated following customer revision request (Value: ₹${Number(quote.final_quote_value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}). Original Quotation: #${parentQuoteNo}.`
        : isDraftQuote
          ? `Quotation Draft #${quote.quotation_no || quote.id} created (Value: ₹${quote.final_quote_value || 0}).`
          : `Proposal Sent: Quotation #${quote.quotation_no || quote.id} generated & sent (Value: ₹${quote.final_quote_value || 0}). Stage advanced to Proposal Sent.`;

      await Promise.all(leads.map(async (l) => {
        const curRemarks = Array.isArray(l.remarks) ? [...l.remarks] : [];
        curRemarks.push({
          date: dateStr,
          time: timeStr,
          text: activityText,
          stage: "Quotations",
          response_type: isRevision ? "quotation_revised" : "positive",
          author: {
            name: req.user?.fullName || req.user?.full_name || "Sales Representative",
            designation: req.user?.designation || req.user?.role || "Staff",
            department: req.user?.department || "Sales & Marketing"
          }
        });

        const [, , actRes] = await Promise.all([
          supabase
            .from("leads")
            .update({ status: "Quotations", remarks: curRemarks, updated_at: new Date() })
            .eq("id", l.id),
          supabase.from("lead_stage_history").insert([{
            lead_id: l.id,
            stage: "Quotations",
            transition_reason: isRevision
              ? `Revised Quotation #${quote.quotation_no || quote.id} generated (Original: #${parentQuoteNo})`
              : `Quotation #${quote.quotation_no || quote.id} generated`
          }]).then((r) => r, () => ({})),
          // lead_activities columns only (quote reference goes in metadata; performed_by is the employee id)
          supabase.from("lead_activities").insert([{
            lead_id: l.id,
            stage: "Quotations",
            activity_type: isRevision ? `Revised Quote: #${quote.quotation_no || quote.id}` : "quotation_dispatched",
            response_type: isRevision ? "quotation_revised" : "quotation_sent",
            performed_by: toSafeInt(req.user?.employeeRecordId),
            performed_by_name: req.user?.fullName || req.user?.full_name || null,
            performed_by_emp_id: req.user?.employeeId || null,
            performed_by_designation: req.user?.designation || req.user?.role || null,
            performed_by_dept: req.user?.department || null,
            notes: activityText,
            outcome: isRevision ? "quotation_revised" : "quotation_sent",
            metadata: { quotation_id: quote.id, quotation_no: quote.quotation_no, branch_name: req.user?.branchName || null },
            created_at: now.toISOString()
          }]),
        ]);
        if (actRes?.error) console.warn("[createQuotation] lead activity log not saved:", actRes.error.message);
      }));
    })().catch((leadProgErr) => {
      console.warn("Could not auto-advance lead pipeline to Quotations:", leadProgErr.message);
    });

    await Promise.all([fabricSamStep, auditStep, parentStep, leadStep]);

    res.json({
      success: true,
      quotationId: quote.id,
      designNumberAlreadyExists: anyDesignNumberAlreadyExists,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// 4. Delete a quotation
exports.deleteQuotation = async (req, res) => {
  try {
    const { id } = req.params;

    const { error } = await supabase.from("quotations").delete().eq("id", id);

    if (error) throw error;

    // Log action if available
    try {
      const { logAction } = require("../utils/logger");
      await logAction(req.user.id, "DELETE", "quotation", id, {
        quotation_id: id,
      });
    } catch (logErr) {
      console.error("Logging failed:", logErr.message);
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// 5. Calculate Organization Sizing and Measurement Audits live
exports.calculateOrgMeasurements = async (req, res) => {
  try {
    const { orgId } = req.params;

    // 1. Fetch Organization Departments
    const { data: departments, error: deptError } = await supabase
      .from("departments")
      .select("*")
      .eq("organization_id", orgId);

    if (deptError) throw deptError;

    // 2. Fetch all registry members inside the organization
    const { data: members, error: memError } = await supabase
      .from("registry_members")
      .select("id, full_name, gender, department_id")
      .eq("organization_id", orgId);

    if (memError) throw memError;

    // 3. Fetch industry templates for this organization to extract linked products & designs
    const { data: templates, error: templatesError } = await supabase
      .from("industry_templates")
      .select("*")
      .eq("organization_id", orgId);

    if (templatesError) throw templatesError;

    // 3a. Extract all unique product_ids from template configs
    const productIdSet = new Set();

    (templates || []).forEach((tmpl) => {
      const configs = [
        ...(tmpl.boys_config || []),
        ...(tmpl.girls_config || []),
      ];
      configs.forEach((cfg) => {
        if (cfg.product_id) productIdSet.add(cfg.product_id);
      });
    });

    const productIds = Array.from(productIdSet);

    // 3b. Fetch linked products (with product type info)
    let templateProducts = [];
    if (productIds.length > 0) {
      const { data: prods, error: prodsError } = await supabase
        .from("products")
        .select(
          "id, name, art_number, gender, sam_value, materials, product_types(id, name)",
        )
        .in("id", productIds);
      if (!prodsError) templateProducts = prods || [];
    }

    // 3c. Build enriched template line items (product info)
    const templateLineItems = [];
    (templates || []).forEach((tmpl) => {
      const configs = [
        ...(tmpl.boys_config || []),
        ...(tmpl.girls_config || []),
      ];
      configs.forEach((cfg) => {
        const product = templateProducts.find(
          (p) => String(p.id) === String(cfg.product_id),
        );
        if (product) {
          templateLineItems.push({
            product_id: product.id,
            art_number: product.art_number,
            product_name: product.name,
            gender: product.gender,
            sam_value: product.sam_value,
            materials: product.materials,
            product_type: product.product_types?.name || null,
            design_id: null,
            design_code: null,
            template_quantity: cfg.quantity || null,
          });
        }
      });
    });

    if (!members || members.length === 0) {
      return res.json({
        total_entities: 0,
        measured_count: 0,
        pending_count: 0,
        missing_count: 0,
        size_distribution: {},
        departments: departments || [],
        entities: [],
        template_line_items: templateLineItems,
      });
    }

    const memberIds = members.map((m) => m.id);

    // 4. Fetch all measurements for these members
    const { data: measurements, error: measError } = await supabase
      .from("measurements")
      .select("id, member_id, suggested_size, dynamic_data, status, recorded_at")
      .in("member_id", memberIds)
      .order("recorded_at", { ascending: false });

    if (measError) throw measError;

    // 5. Map each member to their latest measurement
    const memberLatestMeas = {};
    if (measurements) {
      measurements.forEach((m) => {
        const mid = String(m.member_id);
        // Since ordered by recorded_at desc, the first one encountered is the latest
        if (!memberLatestMeas[mid]) {
          memberLatestMeas[mid] = m;
        }
      });
    }

    // 6. Compute tallies and distributions
    let measured_count = 0;
    let pending_count = 0;
    let missing_count = 0;
    const size_distribution = {};

    const enrichedEntities = members.map((m) => {
      const latest = memberLatestMeas[String(m.id)];
      let mStatus = "Missing";
      let activeSize = "";

      if (latest) {
        if (latest.status === "Approved" || latest.status === "Completed") {
          mStatus = "Completed";
          activeSize = latest.suggested_size || "";
          measured_count++;
        } else if (latest.status === "Pending") {
          mStatus = "Pending";
          activeSize = latest.suggested_size || "";
          pending_count++;
        } else {
          // E.g. Rejected
          mStatus = "Missing";
          missing_count++;
        }
      } else {
        missing_count++;
      }

      // Clean and normalize suggested size to standard dual-measurement format (e.g. "38 × 28")
      let cleanedSize = "";
      if (activeSize) {
        cleanedSize = normalizeSize(activeSize);
      } else if (latest?.dynamic_data && typeof latest.dynamic_data === "object") {
        const firstGarment = Object.keys(latest.dynamic_data)[0];
        if (firstGarment && typeof latest.dynamic_data[firstGarment] === "object") {
          cleanedSize = suggestDualSize(firstGarment, latest.dynamic_data[firstGarment]);
        }
      }

      if (mStatus === "Completed" && cleanedSize) {
        size_distribution[cleanedSize] =
          (size_distribution[cleanedSize] || 0) + 1;
      }

      return {
        id: m.id,
        full_name: m.full_name,
        gender: m.gender,
        department_id: m.department_id,
        measurement_status: mStatus,
        suggested_size: cleanedSize || "38 × 28", // Default dual size for top wear
      };
    });

    res.json({
      total_entities: members.length,
      measured_count,
      pending_count,
      missing_count,
      size_distribution,
      departments: departments || [],
      entities: enrichedEntities,
      template_line_items: templateLineItems,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// 6. Update an existing quotation and its items
exports.updateQuotation = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      title,
      quotation_no,
      organization_id,
      status,
      estimated_expenses,
      total_estimated_time,
      production_days_estimate,
      expected_delivery_date,
      profit_margin_percent,
      final_quote_value,
      metrics_summary,
      pdf_html,
      items, // Array of items
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: "Quotation title is required" });
    }
    if (!organization_id) {
      return res
        .status(400)
        .json({ error: "Organization (customer) is required" });
    }
    if (!items || !items.length) {
      return res
        .status(400)
        .json({ error: "At least one product item is required" });
    }

    // Retrieve existing quotation first: its lock / status checks must run before any design number is created
    const { data: existingQuote } = await supabase
      .from("quotations")
      .select("group_design_number_id, status, metrics_summary")
      .eq("id", id)
      .maybeSingle();

    // The editor sends a fresh metrics_summary; keep the audit trail it doesn't know about
    // (customer follow-up log, who created the quote, who approved/returned it).
    const prevMs = existingQuote?.metrics_summary || {};
    const AUDIT_KEYS = [
      "followups",
      "created_by_id", "created_by_name", "created_by_designation", "created_by_department",
      "bm_approved_by", "bm_approved_by_name", "bm_approved_at",
      "bm_rejected_by", "bm_rejected_by_name", "bm_rejected_at",
      "submitted_to_bm_by", "submitted_to_bm_by_name",
    ];
    const preservedAudit = {};
    AUDIT_KEYS.forEach((k) => {
      if (prevMs[k] !== undefined && (metrics_summary || {})[k] === undefined) preservedAudit[k] = prevMs[k];
    });

    if (existingQuote && existingQuote.status === "Approved") {
      return res.status(400).json({
        error:
          "Approved quotations are locked and cannot be modified. Please duplicate or create a new revision.",
      });
    }
    // The editor may change a quote's content only while it is a Draft (incl. returned by BM / Ops), and it
    // never sets the workflow status (that is done by Send to BM / BM / Ops / customer actions).
    if (existingQuote && (existingQuote.status || "Draft") !== "Draft") {
      return res.status(400).json({
        error: `Only draft quotations can be edited (status: ${existingQuote.status}). Ask the approver to return it, or revise it after the customer's response.`,
      });
    }

    // Design numbers for each line (existing ones looked up together; new ones created one by one)
    const anyDesignNumberAlreadyExists = await resolveDesignNumbersForItems(items);
    console.log(`[UPDATE QUOTATION] Design numbers resolved for ${items.length} item(s) on quotation ${id}`);

    // Find or create group design number (with smart nested resolve and auto-fallback generation)
    const groupDesignNumberId = await resolveGroupDesignNumberForQuotation(
      items,
      metrics_summary,
      existingQuote?.group_design_number_id,
    );

    // Update the quotation header (with fallback if estimated_expenses column is missing from schema cache)
    const quoteUpdatePayload = {
      title: title.trim(),
      quotation_no: quotation_no ? quotation_no.trim() : undefined,
      organization_id,
      status: existingQuote?.status || "Draft",
      estimated_expenses: estimated_expenses || 0,
      total_estimated_time: total_estimated_time || "",
      production_days_estimate: production_days_estimate || 0,
      expected_delivery_date: expected_delivery_date || null,
      profit_margin_percent: profit_margin_percent || 0,
      final_quote_value: final_quote_value || 0,
      metrics_summary: {
        ...preservedAudit,
        ...(metrics_summary || {}),
        estimated_expenses: estimated_expenses || 0,
      },
      pdf_html: pdf_html || undefined,
      group_design_number_id: groupDesignNumberId,
      updated_at: new Date(),
    };

    let { data: quote, error: quoteError } = await supabase
      .from("quotations")
      .update(quoteUpdatePayload)
      .eq("id", id)
      .select()
      .single();

    if (
      quoteError &&
      (quoteError.message?.includes("estimated_expenses") ||
        quoteError.details?.includes("estimated_expenses") ||
        quoteError.code === "PGRST204")
    ) {
      console.warn(
        "⚠️ [QUOTATION] estimated_expenses column missing in quotations schema cache, retrying update without column...",
      );
      const fallbackPayload = { ...quoteUpdatePayload };
      delete fallbackPayload.estimated_expenses;
      const retryRes = await supabase
        .from("quotations")
        .update(fallbackPayload)
        .eq("id", id)
        .select()
        .single();
      quote = retryRes.data;
      quoteError = retryRes.error;
    }

    if (quoteError) {
      throw quoteError;
    }

    // Delete existing quotation items
    const { error: deleteError } = await supabase
      .from("quotation_items")
      .delete()
      .eq("quotation_id", id);

    if (deleteError) throw deleteError;

    // Format items with quotation ID
    const itemsToInsert = items.map((item) => {
      const breakdown = {
        ...(item.size_breakdown || {}),
        product_id:
          item.product_id ||
          (item.size_breakdown && item.size_breakdown.product_id) ||
          null,
        product_name:
          item.product_name ||
          item.name ||
          (item.size_breakdown && item.size_breakdown.product_name) ||
          null,
        art_number:
          item.art_number ||
          (item.size_breakdown && item.size_breakdown.art_number) ||
          null,
        fabric_id:
          item.fabric_id ||
          (item.size_breakdown && item.size_breakdown.fabric_id) ||
          null,
        main_fabric_meters:
          item.main_fabric_meters !== undefined
            ? item.main_fabric_meters
            : (item.size_breakdown && item.size_breakdown.main_fabric_meters) ||
            null,
        attachment_fabric1_id:
          item.attachment_fabric1_id ||
          (item.size_breakdown && item.size_breakdown.attachment_fabric1_id) ||
          null,
        attachment_fabric1_meters:
          item.attachment_fabric1_meters !== undefined
            ? item.attachment_fabric1_meters
            : (item.size_breakdown &&
              item.size_breakdown.attachment_fabric1_meters) ||
            null,
        attachment_fabric2_id:
          item.attachment_fabric2_id ||
          (item.size_breakdown && item.size_breakdown.attachment_fabric2_id) ||
          null,
        attachment_fabric2_meters:
          item.attachment_fabric2_meters !== undefined
            ? item.attachment_fabric2_meters
            : (item.size_breakdown &&
              item.size_breakdown.attachment_fabric2_meters) ||
            null,
        trims:
          item.trims ||
          (item.size_breakdown && item.size_breakdown.trims) ||
          [],
        button_id:
          item.button_id ||
          (item.size_breakdown && item.size_breakdown.button_id) ||
          null,
        thread_id:
          item.thread_id ||
          (item.size_breakdown && item.size_breakdown.thread_id) ||
          null,
        sam_value:
          item.sam_value !== undefined
            ? item.sam_value
            : (item.size_breakdown && item.size_breakdown.sam_value) || null,
        design_number:
          item.design_number ||
          (item.size_breakdown && item.size_breakdown.design_number) ||
          null,
        is_manual:
          item.is_manual !== undefined
            ? item.is_manual
            : item.size_breakdown && item.size_breakdown.is_manual !== undefined
              ? item.size_breakdown.is_manual
              : false,
        fabric_cost_per_item: item.fabric_cost_per_item || 0,
        accessories_cost_per_item: item.accessories_cost_per_item || 0,
        labor_cost_per_item: item.labor_cost_per_item || 0,
      };

      return {
        quotation_id: id,
        product_type_id: item.product_type_id || null,
        quantity: item.quantity || 1,
        unit_price: item.unit_price || 0,
        total_price: item.total_price || 0,
        size_breakdown: breakdown,
        fabric_cost_per_item: item.fabric_cost_per_item || 0,
        accessories_cost_per_item: item.accessories_cost_per_item || 0,
        labor_cost_per_item: item.labor_cost_per_item || 0,
        is_manual: item.is_manual !== undefined ? item.is_manual : false,
        manual_item_name:
          item.product_name || item.name || item.manual_item_name || null,
        notes: JSON.stringify(breakdown),
      };
    });

    // Insert quotation items with robust multi-tier fallback for schema cache / column differences
    let itemsError = null;
    const initialRes = await supabase
      .from("quotation_items")
      .insert(itemsToInsert);

    if (initialRes.error) {
      console.warn(
        "Update quotation_items insert failed:",
        initialRes.error.message,
      );
      // Tier 1: Try without separate cost columns and product_type_id
      const tier1Items = itemsToInsert.map((it) => {
        const {
          product_type_id,
          fabric_cost_per_item,
          accessories_cost_per_item,
          labor_cost_per_item,
          ...rest
        } = it;
        return rest;
      });
      const t1Res = await supabase.from("quotation_items").insert(tier1Items);
      if (!t1Res.error) {
        itemsError = null;
      } else {
        console.warn(
          "Tier 1 update quotation_items insert failed:",
          t1Res.error.message,
        );
        // Tier 2: Try with size_breakdown + basic fields
        const tier2Items = itemsToInsert.map((it) => ({
          quotation_id: it.quotation_id,
          quantity: it.quantity,
          unit_price: it.unit_price,
          total_price: it.total_price,
          size_breakdown: it.size_breakdown,
          notes: it.notes,
          is_manual: it.is_manual,
          manual_item_name: it.manual_item_name,
        }));
        const t2Res = await supabase.from("quotation_items").insert(tier2Items);
        if (!t2Res.error) {
          itemsError = null;
        } else {
          // Tier 3: Absolute minimal fields
          const tier3Items = itemsToInsert.map((it) => ({
            quotation_id: it.quotation_id,
            quantity: it.quantity,
            unit_price: it.unit_price,
            total_price: it.total_price,
            notes: it.notes,
            is_manual: it.is_manual,
            manual_item_name: it.manual_item_name,
          }));
          const t3Res = await supabase.from("quotation_items").insert(tier3Items);
          itemsError = t3Res.error || null;
        }
      }
    } else {
      itemsError = null;
    }

    if (itemsError) {
      throw itemsError;
    }

    // Auto-update fabrics latest_sam values from quotation
    await updateFabricLatestSAMs(items);

    // Auto-advance linked lead to Deals (SO Draft) upon Ops quotation approval
    if (quote.status === "Approved" && organization_id) {
      try {
        let { data: matchedLeads } = await supabase
          .from("leads")
          .select("id, status, remarks")
          .eq("organization_id", organization_id);

        if (!matchedLeads || matchedLeads.length === 0) {
          const { data: org } = await supabase
            .from("organizations")
            .select("name")
            .eq("id", organization_id)
            .maybeSingle();

          if (org && org.name) {
            const { data: leadsByName } = await supabase
              .from("leads")
              .select("id, status, remarks")
              .ilike("name", org.name.trim());
            matchedLeads = leadsByName;
          }
        }

        if (matchedLeads && matchedLeads.length > 0) {
          const now = new Date();
          const dateStr = now.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
          const timeStr = now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });

          for (const ml of matchedLeads) {
            if (ml.status !== "SO Converted Deals") {
              let curRemarks = Array.isArray(ml.remarks) ? [...ml.remarks] : [];
              curRemarks.push({
                date: dateStr,
                time: timeStr,
                text: `Quotation #${quote.quotation_no || id} approved by Operations Team. Advanced to Deals as SO Draft.`,
                stage: "Deals",
                response_type: "positive",
                author: {
                  name: req.user?.fullName || req.user?.full_name || "Operations Team",
                  role: "Operations"
                }
              });

              await supabase
                .from("leads")
                .update({
                  status: "Deals",
                  remarks: curRemarks,
                  updated_at: new Date()
                })
                .eq("id", ml.id);

              await supabase.from("lead_stage_history").insert([{
                lead_id: ml.id,
                stage: "Deals",
                transition_reason: `Quotation #${quote.quotation_no || id} approved by Operations Team (SO Draft)`
              }]).then(() => { }, () => { });

              await supabase.from("lead_activities").insert([{
                lead_id: ml.id,
                stage: "Deals",
                activity_type: "quotation_approved_by_ops",
                performed_by_name: req.user?.fullName || req.user?.full_name || "Operations Team",
                notes: `Quotation #${quote.quotation_no || id} approved by Operations Team. Pipeline advanced to Deals as SO Draft.`,
                outcome: "deal_won"
              }]).then(() => { }, () => { });
            }
          }
        }
      } catch (leadAdvErr) {
        console.warn("Could not auto-advance lead to Deals upon Ops approval:", leadAdvErr.message);
      }
    }

    // Log action if available
    try {
      const { logAction } = require("../utils/logger");
      const actionLabel =
        quote.status === "Approved" ? "QUOTATION_APPROVED" : "UPDATE";
      await logAction(req.user.id, actionLabel, "quotation", id, {
        quotation_no: quote.quotation_no,
        final_quote_value: quote.final_quote_value,
        status: quote.status,
      });
    } catch (logErr) {
      console.error("Logging failed:", logErr.message);
    }

    res.json({
      success: true,
      quotationId: id,
      designNumberAlreadyExists: anyDesignNumberAlreadyExists,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// 7. Submit Quotation to Branch Manager (Marketing Staff)
exports.submitToBranchManager = async (req, res) => {
  try {
    const { id } = req.params;

    // Fetch existing quotation
    const { data: quotation, error: fetchError } = await supabase
      .from("quotations")
      .select("id, quotation_no, status, metrics_summary, organization_id")
      .eq("id", id)
      .single();

    if (fetchError || !quotation) {
      return res.status(404).json({ error: "Quotation not found." });
    }

    if (quotation.status === "Approved") {
      return res
        .status(400)
        .json({
          error: "Quotation has already been approved and cannot be submitted.",
        });
    }

    if (quotation.status === "BM Approved" || quotation.status === "Pending") {
      return res
        .status(400)
        .json({
          error:
            "Quotation has already been approved by Branch Manager.",
        });
    }

    const submittedAt = new Date().toISOString();
    const updatedMetrics = {
      ...(quotation.metrics_summary || {}),
      submitted_to_bm: true,
      submitted_to_bm_at: submittedAt,
      submitted_to_bm_by: req.user?.id || null,
      submitted_to_bm_by_name: req.user?.fullName || req.user?.email || null,
      bm_approved: false,
      needs_revision: false,
      bm_rejection_reason: null,
    };

    const { data: updatedQuote, error: updateError } = await supabase
      .from("quotations")
      .update({
        status: "Pending Branch Approval",
        metrics_summary: updatedMetrics,
        updated_at: submittedAt,
      })
      .eq("id", id)
      .select(
        "*, organizations(name, branch_id), group_design_number:group_design_numbers(code)",
      )
      .single();

    if (updateError) throw updateError;

    // Log record activity
    try {
      await supabase.from("record_activity_logs").insert([
        {
          entity_type: "Quotation",
          entity_id: quotation.id,
          action: "SUBMIT_TO_BRANCH_MANAGER",
          performed_by: toSafeInt(req.user?.id),
          performed_by_name: req.user?.fullName || req.user?.email || null,
          details: {
            quotation_no: quotation.quotation_no,
            status: "Pending Branch Approval",
            submitted_at: submittedAt,
          },
          created_at: submittedAt,
        },
      ]);
    } catch (logErr) {
      console.warn(
        "[QuotationController] Activity log failed:",
        logErr.message,
      );
    }

    await notifyQuoteEvent(req, id, 'quote_submitted_bm');
    res.json({
      success: true,
      message: `Quotation ${quotation.quotation_no} submitted to Branch Manager for approval.`,
      quotation: updatedQuote,
    });
  } catch (err) {
    console.error("[QuotationController] submitToBranchManager error:", err);
    res.status(500).json({ error: err.message });
  }
};

// 8. Branch Manager Approves Quotation & Submits to Operations Team
exports.bmApproveAndSubmitToOps = async (req, res) => {
  try {
    const { id } = req.params;
    const { notes } = req.body || {};
    const userPermissions = Array.isArray(req.user?.permissions)
      ? req.user.permissions
      : [];
    const userRole = (req.user?.role || "").toLowerCase();
    const isAdmin =
      ["admin", "super admin", "superadmin", "corporate"].includes(userRole) ||
      userPermissions.includes("all");
    const hasOpsAuthority =
      isAdmin ||
      userRole === "branch manager" ||
      userPermissions.includes("submit_quotations_ops") ||
      userPermissions.includes("corporate_approver");

    if (!hasOpsAuthority) {
      return res
        .status(403)
        .json({
          error:
            "Quotation approval is strictly restricted to Branch Managers and Administrators.",
        });
    }

    // Fetch existing quotation
    const { data: quotation, error: fetchError } = await supabase
      .from("quotations")
      .select(
        "id, quotation_no, status, metrics_summary, organization_id, branch_id, organizations(branch_id)",
      )
      .eq("id", id)
      .single();

    if (fetchError || !quotation) {
      return res.status(404).json({ error: "Quotation not found." });
    }

    if (quotation.status === "Approved") {
      return res
        .status(400)
        .json({ error: "Quotation has already been approved." });
    }
    if (quotation.status !== "Pending Branch Approval") {
      return res.status(400).json({ error: `This quotation is not waiting for BM approval (status: ${quotation.status || "Draft"}).` });
    }

    // Enforce branch scope if branch manager
    if (!isAdmin && req.user?.branchId) {
      const quoteBranchId = quotation.branch_id || quotation.organizations?.branch_id;
      if (
        quoteBranchId &&
        String(quoteBranchId) !== String(req.user.branchId)
      ) {
        return res
          .status(403)
          .json({
            error:
              "You are only authorized to approve quotations for your designated branch.",
          });
      }
    }

    const approvedAt = new Date().toISOString();
    const updatedMetrics = {
      ...(quotation.metrics_summary || {}),
      submitted_to_bm: true,
      bm_approved: true,
      bm_approved_at: approvedAt,
      bm_approved_by: req.user?.id || null,
      bm_approved_by_name: req.user?.fullName || req.user?.email || null,
      bm_notes: notes
        ? String(notes).trim()
        : quotation.metrics_summary?.bm_notes || null,
      bm_rejection_reason: null,
      needs_revision: false,
      returned_by: null,
    };

    const { data: updatedQuote, error: updateError } = await supabase
      .from("quotations")
      .update({
        status: "BM Approved",
        metrics_summary: updatedMetrics,
        updated_at: approvedAt,
      })
      .eq("id", id)
      .select(
        "*, organizations(name, branch_id), group_design_number:group_design_numbers(code)",
      )
      .single();

    if (updateError) throw updateError;

    // Log record activity
    try {
      await supabase.from("record_activity_logs").insert([
        {
          entity_type: "Quotation",
          entity_id: quotation.id,
          action: "BRANCH_MANAGER_APPROVED",
          performed_by: toSafeInt(req.user?.id),
          performed_by_name: req.user?.fullName || req.user?.email || null,
          details: {
            quotation_no: quotation.quotation_no,
            status: "BM Approved",
            approved_at: approvedAt,
            notes: notes || null,
          },
          created_at: approvedAt,
        },
      ]);
    } catch (logErr) {
      console.warn(
        "[QuotationController] Activity log failed:",
        logErr.message,
      );
    }

    await notifyQuoteEvent(req, id, 'quote_bm_approved');
    try {
      let leadQ = supabase.from('leads').select('id, remarks').order('id', { ascending: false }).limit(5);
      if (quotation.lead_id) leadQ = leadQ.eq('id', quotation.lead_id);
      else if (quotation.organization_id) leadQ = leadQ.eq('organization_id', quotation.organization_id);
      const { data: matchedLeads } = (quotation.lead_id || quotation.organization_id) ? await leadQ : { data: [] };
      const dateStr = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      const timeStr = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      for (const ml of matchedLeads || []) {
        const curRemarks = Array.isArray(ml.remarks) ? [...ml.remarks] : [];
        curRemarks.push({
          date: dateStr,
          time: timeStr,
          text: `BM Approved Quotation #${quotation.quotation_no || id}${notes ? `: ${notes}` : ''}.`,
          stage: 'Quotations',
          response_type: 'positive',
          author: {
            name: req.user?.fullName || req.user?.email || 'Branch Manager',
            designation: req.user?.designation || req.user?.role || 'Branch Manager',
            department: req.user?.department || 'Management',
          },
        });
        await supabase.from('leads').update({ remarks: curRemarks, updated_at: approvedAt }).eq('id', ml.id);
      }
    } catch (remErr) {
      console.warn('[bmApprove] Lead remark warning:', remErr.message);
    }
    res.json({
      success: true,
      message: `Quotation ${quotation.quotation_no} approved by Branch Manager. Ready for customer proposal.`,
      quotation: updatedQuote,
    });
  } catch (err) {
    console.error("[QuotationController] bmApproveAndSubmitToOps error:", err);
    res.status(500).json({ error: err.message });
  }
};

// 9. Branch Manager Rejects Quotation back to Draft with Revision Notes
exports.bmRejectQuotation = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body || {};
    const userPermissions = Array.isArray(req.user?.permissions)
      ? req.user.permissions
      : [];
    const userRole = (req.user?.role || "").toLowerCase();
    const isAdmin =
      ["admin", "super admin", "superadmin", "corporate"].includes(userRole) ||
      userPermissions.includes("all");
    const hasOpsAuthority =
      isAdmin ||
      userRole === "branch manager" ||
      userPermissions.includes("submit_quotations_ops") ||
      userPermissions.includes("corporate_approver");

    if (!hasOpsAuthority) {
      return res
        .status(403)
        .json({
          error:
            "Quotation revision requests are strictly restricted to Branch Managers and Administrators.",
        });
    }

    if (!reason || !String(reason).trim()) {
      return res
        .status(400)
        .json({
          error: "A valid reason or instruction for revision is required.",
        });
    }

    // Fetch existing quotation
    const { data: quotation, error: fetchError } = await supabase
      .from("quotations")
      .select(
        "id, quotation_no, status, metrics_summary, organization_id, branch_id, organizations(branch_id)",
      )
      .eq("id", id)
      .single();

    if (fetchError || !quotation) {
      return res.status(404).json({ error: "Quotation not found." });
    }

    if (quotation.status === "Approved") {
      return res
        .status(400)
        .json({ error: "Approved quotations cannot be rejected." });
    }
    if (quotation.status !== "Pending Branch Approval") {
      return res.status(400).json({ error: `This quotation is not waiting for BM approval (status: ${quotation.status || "Draft"}).` });
    }

    // Enforce branch scope if branch manager
    if (!isAdmin && req.user?.branchId) {
      const quoteBranchId = quotation.branch_id || quotation.organizations?.branch_id;
      if (
        quoteBranchId &&
        String(quoteBranchId) !== String(req.user.branchId)
      ) {
        return res
          .status(403)
          .json({
            error:
              "You are only authorized to review quotations for your designated branch.",
          });
      }
    }

    const rejectedAt = new Date().toISOString();
    const updatedMetrics = {
      ...(quotation.metrics_summary || {}),
      submitted_to_bm: false,
      bm_approved: false,
      needs_revision: true,
      bm_rejection_reason: String(reason).trim(),
      bm_rejected_at: rejectedAt,
      bm_rejected_by: req.user?.id || null,
      bm_rejected_by_name: req.user?.fullName || req.user?.email || null,
      submitted_to_ops: false,
      returned_by: "bm", // shown as "Returned by BM"
    };

    const { data: updatedQuote, error: updateError } = await supabase
      .from("quotations")
      .update({
        status: "Draft",
        metrics_summary: updatedMetrics,
        updated_at: rejectedAt,
      })
      .eq("id", id)
      .select(
        "*, organizations(name, branch_id), group_design_number:group_design_numbers(code)",
      )
      .single();

    if (updateError) throw updateError;

    // Log record activity
    try {
      await supabase.from("record_activity_logs").insert([
        {
          entity_type: "Quotation",
          entity_id: quotation.id,
          action: "BRANCH_MANAGER_REJECTED",
          performed_by: toSafeInt(req.user?.id),
          performed_by_name: req.user?.fullName || req.user?.email || null,
          details: {
            quotation_no: quotation.quotation_no,
            reason: String(reason).trim(),
            status: "Draft",
            rejected_at: rejectedAt,
          },
          created_at: rejectedAt,
        },
      ]);
    } catch (logErr) {
      console.warn(
        "[QuotationController] Activity log failed:",
        logErr.message,
      );
    }

    await notifyQuoteEvent(req, id, 'quote_bm_returned');
    try {
      let leadQ = supabase.from('leads').select('id, remarks').order('id', { ascending: false }).limit(5);
      if (quotation.lead_id) leadQ = leadQ.eq('id', quotation.lead_id);
      else if (quotation.organization_id) leadQ = leadQ.eq('organization_id', quotation.organization_id);
      const { data: matchedLeads } = (quotation.lead_id || quotation.organization_id) ? await leadQ : { data: [] };
      const dateStr = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      const timeStr = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      for (const ml of matchedLeads || []) {
        const curRemarks = Array.isArray(ml.remarks) ? [...ml.remarks] : [];
        curRemarks.push({
          date: dateStr,
          time: timeStr,
          text: `BM Rejected Quotation #${quotation.quotation_no || id} to Draft: ${String(reason).trim()}`,
          stage: 'Quotations',
          response_type: 'negative',
          author: {
            name: req.user?.fullName || req.user?.email || 'Branch Manager',
            designation: req.user?.designation || req.user?.role || 'Branch Manager',
            department: req.user?.department || 'Management',
          },
        });
        await supabase.from('leads').update({ remarks: curRemarks, updated_at: rejectedAt }).eq('id', ml.id);
      }
    } catch (remErr) {
      console.warn('[bmReject] Lead remark warning:', remErr.message);
    }
    res.json({
      success: true,
      message: `Quotation ${quotation.quotation_no} returned to Draft for revisions.`,
      quotation: updatedQuote,
    });
  } catch (err) {
    console.error("[QuotationController] bmRejectQuotation error:", err);
    res.status(500).json({ error: err.message });
  }
};

// 10. Direct Submit Quotation to Operations Team (Branch Managers with Ops Submission authority)
exports.submitToOps = async (req, res) => {
  try {
    const { id } = req.params;
    const userPermissions = Array.isArray(req.user?.permissions)
      ? req.user.permissions
      : [];
    const userRole = (req.user?.role || "").toLowerCase();
    const isAdmin =
      ["admin", "super admin", "superadmin", "corporate"].includes(userRole) ||
      userPermissions.includes("all");
    const hasOpsAuthority =
      isAdmin ||
      userPermissions.includes("submit_quotations_ops") ||
      userPermissions.includes("corporate_approver");

    if (!hasOpsAuthority) {
      return res
        .status(403)
        .json({
          error:
            "Direct quotation submission to the operations team is strictly restricted to Branch Managers and Administrators with Ops Submission authority.",
        });
    }

    // Fetch existing quotation
    const { data: quotation, error: fetchError } = await supabase
      .from("quotations")
      .select("id, quotation_no, status, metrics_summary, organization_id")
      .eq("id", id)
      .single();

    if (fetchError || !quotation) {
      return res.status(404).json({ error: "Quotation not found." });
    }

    if (quotation.status === "Approved") {
      return res
        .status(400)
        .json({
          error:
            "Quotation has already been approved and cannot be resubmitted.",
        });
    }

    const isAlreadySubmitted =
      quotation.status === "Pending" ||
      quotation.metrics_summary?.submitted_to_ops;
    if (
      isAlreadySubmitted &&
      quotation.status !== "Draft" &&
      quotation.status !== "Pending Branch Approval"
    ) {
      return res
        .status(400)
        .json({
          error: "Quotation has already been submitted to the operations team.",
        });
    }

    const submittedAt = new Date().toISOString();
    const updatedMetrics = {
      ...(quotation.metrics_summary || {}),
      submitted_to_bm: true,
      bm_approved: true,
      bm_approved_at: submittedAt,
      bm_approved_by: req.user?.id || null,
      bm_approved_by_name: req.user?.fullName || req.user?.email || null,
      submitted_to_ops: true,
      submitted_to_ops_at: submittedAt,
      submitted_to_ops_by: req.user?.id || null,
      submitted_to_ops_by_name: req.user?.fullName || req.user?.email || null,
      needs_revision: false,
      bm_rejection_reason: null,
    };

    const { data: updatedQuote, error: updateError } = await supabase
      .from("quotations")
      .update({
        status: "Pending",
        metrics_summary: updatedMetrics,
        updated_at: submittedAt,
      })
      .eq("id", id)
      .select(
        "*, organizations(name, branch_id), group_design_number:group_design_numbers(code)",
      )
      .single();

    if (updateError) throw updateError;

    // Log record activity
    try {
      await supabase.from("record_activity_logs").insert([
        {
          entity_type: "Quotation",
          entity_id: quotation.id,
          action: "SUBMIT_TO_OPERATIONS",
          performed_by: toSafeInt(req.user?.id),
          performed_by_name: req.user?.fullName || req.user?.email || null,
          details: {
            quotation_no: quotation.quotation_no,
            status: "Pending",
            submitted_at: submittedAt,
            bypassed_branch_approval: isBranchManagerOrAdmin,
          },
          created_at: submittedAt,
        },
      ]);
    } catch (logErr) {
      console.warn(
        "[QuotationController] Activity log failed:",
        logErr.message,
      );
    }

    res.json({
      success: true,
      message: `Quotation ${quotation.quotation_no} submitted to Operations Team successfully.`,
      quotation: updatedQuote,
    });
  } catch (err) {
    console.error("[QuotationController] submitToOps error:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.getSharePDF = async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabase
      .from("quotations")
      .select("pdf_html, quotation_no, status, metrics_summary")
      .eq("id", id)
      .single();

    if (error) throw error;
    if (!data) {
      return res.status(404).send("Quotation not found.");
    }

    // Access: a quote that was emailed has a share token and needs it (?t=...).
    // Older links to customer-approved quotes (no token yet) keep working.
    const shareToken = data.metrics_summary?.share_token;
    if (shareToken) {
      if (String(req.query.t || "") !== String(shareToken)) {
        return res.status(404).send("This proposal link is invalid or has expired.");
      }
    } else if (data.status !== "Approved") {
      return res.status(404).send("Proposal PDF not generated or not approved yet.");
    }
    if (!SHAREABLE_STATUSES.includes(data.status)) {
      return res.status(404).send("This proposal is no longer available.");
    }

    let rawHtml = null; // Always compile dynamically to reflect latest company settings & QR image

    if (!rawHtml) {

      // Dynamically compile PDF HTML for Approved quotations that don't have it saved
      console.log(
        `[Share PDF] Dynamically compiling PDF HTML for approved quotation ID: ${id}`,
      );

      // 1. Fetch full quotation details
      const { data: quote, error: quoteError } = await supabase
        .from("quotations")
        .select(
          "*, organizations(name), group_design_number:group_design_numbers(code)",
        )
        .eq("id", id)
        .single();

      if (quoteError || !quote) {
        return res.status(404).send("Quotation details not found.");
      }

      // 2. Fetch quotation items
      const { data: items, error: itemsError } = await supabase
        .from("quotation_items")
        .select("*")
        .eq("quotation_id", id);

      if (itemsError) throw itemsError;

      const enrichedItems = await enrichQuotationItemsWithDesignNumbers(items);

      // 3. Fetch company settings
      let companySettings = {
        company_name: "Forma Apparels",
        address:
          "63/3608, CD Tower, Arayidathupalam, Kozhikode, Kerala - 673 004, India",
        phone: "(+91) 7902 499 990 | 0495 2 922 992",
        email: "info@formaapparels.com",
        website: "www.formaapparels.com",
        bank_name: "HDFC BANK",
        account_no: "50200076116064",
        branch_name: "MAJESTIC CENTER",
        ifsc_code: "HDFC0001255",
        upi_id: "7902 499 991",
        qr_image: null,
      };

      try {
        const { data: settingsData } = await supabase
          .from("company_settings")
          .select("*")
          .eq("id", 1)
          .maybeSingle();
        if (settingsData) {
          companySettings = { ...companySettings, ...settingsData };
        }
      } catch (e) {
        console.warn("[Share PDF] Failed to load company settings:", e.message);
      }

      // 4. Fetch fabrics (full details for clean display)
      let fabricsList = [];
      try {
        const { data: fabrics } = await supabase
          .from("fabrics")
          .select("*");
        if (fabrics) {
          fabricsList = fabrics;
        }
      } catch (e) {
        console.warn("[Share PDF] Failed to load fabrics:", e.message);
      }

      const formatPdfFabricName = (fabric) => {
        if (!fabric) return "Custom Fabric";
        if (typeof fabric === "string") return fabric.trim() || "Custom Fabric";

        const brand = (fabric.brand_name || fabric.brand || "").toString().trim();
        const quality = (fabric.quality || fabric.quality_name || "").toString().trim();
        const shade = (fabric.shade || fabric.colour || fabric.color || "").toString().trim();

        const qualityIncludesBrand =
          brand && quality && quality.toLowerCase().startsWith(brand.toLowerCase());
        const bqsParts = [
          qualityIncludesBrand ? "" : brand,
          quality,
          shade && (!quality || !quality.toLowerCase().includes(shade.toLowerCase())) ? shade : "",
        ].filter(Boolean);

        let baseText = bqsParts.join(" ").trim();
        if (!baseText) {
          baseText = (fabric.name || fabric.fabric_name || fabric.item_name || fabric.article_code || "Custom Fabric")
            .toString()
            .trim();
          const m = baseText.match(/^(.*?)\s*\(([^)]+)\)$/);
          if (m) {
            baseText = m[1].trim();
            const rawW = m[2].trim();
            const cleanW = rawW.endsWith('"') ? rawW : `${rawW}"`;
            if (baseText.includes(" - ")) {
              const segs = baseText.split(" - ").map((s) => s.trim()).filter(Boolean);
              if (segs.length >= 2) baseText = segs.slice(1).join(" ");
            }
            return `${baseText} /${cleanW}`;
          }
          if (baseText.includes(" - ")) {
            const segs = baseText.split(" - ").map((s) => s.trim()).filter(Boolean);
            if (segs.length >= 2) baseText = segs.slice(1).join(" ");
          }
        }

        const rawWidth =
          fabric.width !== null && fabric.width !== undefined ? String(fabric.width).trim() : "";
        if (rawWidth) {
          const cleanWidth = rawWidth.endsWith('"') ? rawWidth : `${rawWidth}"`;
          if (!baseText.includes(`/${cleanWidth}`) && !baseText.includes(`/${rawWidth}`)) {
            baseText = baseText.replace(new RegExp(`\\s*\\((?:${rawWidth}|${cleanWidth.replace('"', '\\"')})\\)$`), '').trim();
            return `${baseText} /${cleanWidth}`;
          }
        }
        return baseText || "Custom Fabric";
      };

      const fmtINR = (val) =>
        Number(val || 0).toLocaleString("en-IN", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });

      // Compute pricing strictly from live quotation data
      const subtotal = quote.metrics_summary?.pre_tax_subtotal != null
        ? Number(quote.metrics_summary.pre_tax_subtotal)
        : ((items || []).reduce(
          (acc, item) => acc + Number(item.total_price || 0),
          0,
        ) || 0);
      const gstRate = quote.metrics_summary?.gst_percent != null
        ? Number(quote.metrics_summary.gst_percent)
        : 0;
      const finalValue = quote.final_quote_value != null
        ? Number(quote.final_quote_value)
        : subtotal * (1 + gstRate / 100);
      const gstValue = finalValue - subtotal;

      const dateStr = new Date(quote.created_at).toLocaleDateString("en-IN", {
        month: "long",
        day: "numeric",
        year: "numeric",
      });
      const deliveryDateStr = quote.expected_delivery_date
        ? new Date(quote.expected_delivery_date).toLocaleDateString("en-IN", {
          month: "long",
          day: "numeric",
          year: "numeric",
        })
        : "N/A";

      // Construct target departments breakdown HTML if departments are saved
      let departmentsHtml = "";
      if (
        quote.metrics_summary?.departments &&
        quote.metrics_summary.departments.length > 0
      ) {
        const depts = quote.metrics_summary.departments;
        const totalPersons = depts.reduce(
          (sum, d) => sum + (Number(d.persons) || 0),
          0,
        );
        const totalSetsQty = depts.reduce(
          (sum, d) => sum + (Number(d.persons) || 0) * (Number(d.sets) || 0),
          0,
        );

        // Predefined ordering list
        const sortOrder = [
          "KG",
          "CLASS_1", "Class1", "Class 1",
          "CLASS_2", "Class2", "Class 2",
          "CLASS_3", "Class3", "Class 3",
          "CLASS_4", "Class4", "Class 4",
          "CLASS_5", "Class5", "Class 5",
          "CLASS_6", "Class6", "Class 6",
          "CLASS_7", "Class7", "Class 7",
          "CLASS_8", "Class8", "Class 8",
          "CLASS_9", "Class9", "Class 9",
          "CLASS_10", "Class10", "Class 10",
          "CLASS_11", "Class11", "Class 11",
          "CLASS_12", "Class12", "Class 12",
          "COLLEGE_1", "C1", "College 1",
          "COLLEGE_2", "C2", "College 2",
          "CORPORATE", "Corporate",
        ];

        // Sort departments
        const sortedDepts = [...depts].sort((a, b) => {
          const nameA = (a.name || "").trim();
          const nameB = (b.name || "").trim();

          const indexA = sortOrder.indexOf(nameA);
          const indexB = sortOrder.indexOf(nameB);

          if (indexA !== -1 && indexB !== -1) {
            return indexA - indexB;
          }
          if (indexA !== -1) return -1;
          if (indexB !== -1) return 1;

          return nameA.localeCompare(nameB, undefined, {
            numeric: true,
            sensitivity: "base",
          });
        });

        let deptRows = "";
        sortedDepts.forEach((dept) => {
          const dName = dept.name || "Department";
          const dDivision = dept.division || "—";
          const dPersons = Number(dept.persons) || 0;
          const dSets = Number(dept.sets) || 0;
          const dTotal = dPersons * dSets;

          deptRows += `
                      <tr class="hover:bg-gray-50/50 transition-colors">
                        <td class="py-3 px-4 font-black text-gray-800">${dName}</td>
                        <td class="py-3 px-4 text-gray-400">${dDivision}</td>
                        <td class="py-3 px-4 text-right">${dPersons}</td>
                        <td class="py-3 px-4 text-right">${dSets}</td>
                        <td class="py-3 px-4 text-right font-black text-[#C82A2B]">${dTotal}</td>
                      </tr>
                    `;
        });

        departmentsHtml = `
            <div class="py-6 border-b border-gray-100">
              <p class="avoid-break text-[9px] font-black text-gray-400 uppercase tracking-widest mb-3">Target Departments Sizing Breakdown</p>
              <div class="border border-gray-150 rounded-2xl overflow-hidden shadow-sm max-w-2xl bg-white">
                <table class="w-full text-left border-collapse">
                  <thead>
                    <tr class="bg-gray-50 border-b border-gray-150 text-[9px] font-black uppercase tracking-widest text-gray-500">
                      <th class="py-3 px-4">Department Name</th>
                      <th class="py-3 px-4">Division</th>
                      <th class="py-3 px-4 text-right">No. of Persons</th>
                      <th class="py-3 px-4 text-right">Sets per Person</th>
                      <th class="py-3 px-4 text-right font-mono">Total Qty</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-gray-100 font-semibold text-xs text-gray-650">
                    ${deptRows}
                    <!-- Total Row -->
                    <tr class="bg-gray-50/30 border-t border-gray-150 text-[10px] font-black uppercase text-gray-800">
                      <td class="py-3 px-4" colspan="2">Total</td>
                      <td class="py-3 px-4 text-right">${totalPersons}</td>
                      <td class="py-3 px-4"></td>
                      <td class="py-3 px-4 text-right text-[#C82A2B]">${totalSetsQty}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
                `;
      }

      // Construct items HTML
      // Helpers for department and division cleanup
      const getCleanDeptName = (name) => {
        if (!name) return "General Items";
        return name.replace(/\s*\([^)]*\)\s*/g, "").trim();
      };

      const getCleanDivision = (name, fallbackDiv) => {
        if (fallbackDiv) return fallbackDiv;
        if (!name) return "";
        const match = name.match(/\(([^)]+)\)/);
        return match ? match[1].trim() : "";
      };

      let itemsHtml = "";
      if (items && items.length > 0) {
        const standardItems = items.filter(
          (item) => !item.size_breakdown?.is_separate_fabric,
        );
        const hasDeptItems = standardItems.some(
          (item) => item.size_breakdown?.department_name,
        );

        let itemIndex = 1;
        if (hasDeptItems) {
          const groups = {};
          standardItems.forEach((item) => {
            const deptName =
              item.size_breakdown?.department_name || "General Items";
            const cleanDept = getCleanDeptName(deptName);
            if (!groups[cleanDept]) {
              groups[cleanDept] = [];
            }
            groups[cleanDept].push(item);
          });

          Object.entries(groups).forEach(([cleanDeptName, groupItems]) => {
            itemsHtml += `
                            <tr class="bg-gray-50/80 border-t border-b border-gray-150 text-[10px] font-black uppercase text-[#801416] tracking-wider">
                              <td colspan="5" class="py-2.5 px-4 font-black">DEPARTMENT: ${cleanDeptName}</td>
                            </tr>
                        `;

            groupItems.forEach((item) => {
              const pTypeName =
                item.product_name ||
                item.size_breakdown?.product_name ||
                item.manual_item_name ||
                item.product_types?.name ||
                item.product_type_name ||
                "Uniform Item";
              const deptId = item.size_breakdown?.department_id;
              const qty = Number(item.quantity) || 0;

              const deptMeta = quote.metrics_summary?.departments?.find(
                (d) => String(d.id) === String(deptId),
              );
              let divisionName = "";
              if (deptMeta && deptMeta.division) {
                divisionName = deptMeta.division;
              } else if (String(deptId).includes("_")) {
                divisionName = String(deptId).split("_")[1];
              }
              if (!divisionName && item.size_breakdown?.department_name) {
                divisionName = getCleanDivision(
                  item.size_breakdown.department_name,
                );
              }

              const persons = deptMeta ? Number(deptMeta.persons || 0) : 0;
              const sets = deptMeta ? Number(deptMeta.sets || 0) : 0;
              const isDuplicateDivision =
                !divisionName ||
                divisionName.trim().toLowerCase() === cleanDeptName.trim().toLowerCase() ||
                divisionName.trim().toLowerCase() === "main";
              const showDivisionHeader = !isDuplicateDivision || persons > 0;
              const divisionLabel = !isDuplicateDivision ? `Division: ${divisionName}` : "";
              const deptHeader = showDivisionHeader
                ? persons > 0
                  ? [divisionLabel, `(${persons} Persons × ${sets} Sets)`].filter(Boolean).join(" ")
                  : divisionLabel
                : "";

              const productLine = `${pTypeName}`;

              const isSetFabric = Boolean(
                item.size_breakdown?.is_set_fabric ||
                item.size_breakdown?.item_kind === "SET_FABRIC",
              );
              const sfData = item.size_breakdown?.set_fabric;
              let setFabricLine = "";
              if (isSetFabric && sfData && Array.isArray(sfData.components)) {
                const compSummary = sfData.components
                  .map((c) => `${c.pieces_per_set || 1}× ${c.product_name || c.art_number || "Item"} (${Number(c.meters_per_piece || 0).toFixed(2)}m/pc)`)
                  .join(" + ");
                const mPerSet = Number(sfData.meters_per_set || 0);
                setFabricLine = `${compSummary}${mPerSet > 0 ? ` — ${mPerSet.toFixed(2)}m/set` : ""}`;
              }

              const fabricId = item.fabric_id || item.size_breakdown?.fabric_id;
              const fabric = fabricsList.find((f) => String(f.id) === String(fabricId));
              const mainFabricLine = fabricId ? `Fabric (M): ${formatPdfFabricName(fabric)}` : "";

              const att1Id = item.size_breakdown?.attachment_fabric1_id;
              const att1Fabric = fabricsList.find((f) => String(f.id) === String(att1Id));
              const att1Line = att1Id ? `Fabric (A1): ${formatPdfFabricName(att1Fabric)}` : "";

              const att2Id = item.size_breakdown?.attachment_fabric2_id;
              const att2Fabric = fabricsList.find((f) => String(f.id) === String(att2Id));
              const att2Line = att2Id ? `Fabric (A2): ${formatPdfFabricName(att2Fabric)}` : "";

              const selectedSize = item.size_breakdown?.selected_size || item.selected_size;
              const sizeLine = selectedSize ? `<div class="text-gray-500 text-[10px] font-semibold mt-0.5">Size: <span class="font-bold text-gray-800">${selectedSize}</span></div>` : "";
              const itemDesc = (item.description || item.size_breakdown?.description || "").trim();
              const isDuplicateDesc =
                !itemDesc || itemDesc.toLowerCase() === pTypeName.trim().toLowerCase();
              const descLine = !isDuplicateDesc
                ? `<div class="text-gray-500 text-[10px] font-medium mt-0.5">${itemDesc}</div>`
                : "";

              const itemDetailsHtml = `
                                <div class="py-0.5 text-left">
                                  ${deptHeader ? `<div class="font-bold text-gray-500 uppercase text-[9px] tracking-wider">${deptHeader}</div>` : ""}
                                  <div class="font-bold text-gray-800 text-xs">${productLine}</div>
                                  ${mainFabricLine ? `<div class="text-gray-500 text-[10px] font-medium mt-0.5">${mainFabricLine}</div>` : ""}
                                  ${att1Line ? `<div class="text-gray-500 text-[10px] font-medium">${att1Line}</div>` : ""}
                                  ${att2Line ? `<div class="text-gray-500 text-[10px] font-medium">${att2Line}</div>` : ""}
                                  ${setFabricLine ? `<div class="text-gray-500 text-[10px] font-medium mt-0.5">${setFabricLine}</div>` : ""}
                                  ${sizeLine}
                                  ${descLine}
                                </div>
                              `;

              const price = Number(item.unit_price) || 0;
              const total = Number(item.total_price) || 0;

              itemsHtml += `
                              <tr class="border-b border-gray-100 hover:bg-gray-50 transition-colors">
                                <td class="py-3 px-4 text-center text-xs font-bold text-gray-600 align-top">${itemIndex++}</td>
                                <td class="py-3 px-4 align-top">${itemDetailsHtml}</td>
                                <td class="py-3 px-4 text-gray-800 text-xs text-right font-bold font-mono whitespace-nowrap align-top">${qty} pcs</td>
                                <td class="py-3 px-4 text-gray-700 text-xs text-right font-mono whitespace-nowrap align-top">₹ ${fmtINR(price)}</td>
                                <td class="py-3 px-4 text-[#C82A2B] text-xs text-right font-black font-mono whitespace-nowrap align-top">₹ ${fmtINR(total)}</td>
                              </tr>
                            `;
            });
          });
        } else {
          standardItems.forEach((item) => {
            const pTypeName =
              item.product_name ||
              item.size_breakdown?.product_name ||
              item.manual_item_name ||
              item.product_types?.name ||
              item.product_type_name ||
              "Uniform Item";
            const fabricId = item.fabric_id || item.size_breakdown?.fabric_id;
            const fabric = fabricsList.find((f) => String(f.id) === String(fabricId));
            const mainFabricLine = fabricId ? `Fabric (M): ${formatPdfFabricName(fabric)}` : "";

            const qty = Number(item.quantity) || 0;
            const price = Number(item.unit_price) || 0;
            const total = Number(item.total_price) || 0;

            const selectedSize = item.size_breakdown?.selected_size || item.selected_size;
            const sizeLine = selectedSize ? `<div class="text-gray-500 text-[10px] font-semibold mt-0.5">Size: <span class="font-bold text-gray-800">${selectedSize}</span></div>` : "";
            const itemDesc = (item.description || item.size_breakdown?.description || "").trim();
            const isDuplicateDesc =
              !itemDesc || itemDesc.toLowerCase() === pTypeName.trim().toLowerCase();
            const descLine = !isDuplicateDesc
              ? `<div class="text-gray-500 text-[10px] font-medium mt-0.5">${itemDesc}</div>`
              : "";

            const itemDetailsHtml = `
              <div class="py-0.5 text-left">
                <div class="font-bold text-gray-800 text-xs">${pTypeName}</div>
                ${mainFabricLine ? `<div class="text-gray-500 text-[10px] font-medium mt-0.5">${mainFabricLine}</div>` : ""}
                ${sizeLine}
                ${descLine}
              </div>
            `;

            itemsHtml += `
                          <tr class="border-b border-gray-100 hover:bg-gray-50 transition-colors">
                            <td class="py-3 px-4 text-center text-xs font-bold text-gray-600 align-top">${itemIndex++}</td>
                            <td class="py-3 px-4 align-top">${itemDetailsHtml}</td>
                            <td class="py-3 px-4 text-gray-800 text-xs text-right font-bold font-mono whitespace-nowrap align-top">${qty} pcs</td>
                            <td class="py-3 px-4 text-gray-700 text-xs text-right font-mono whitespace-nowrap align-top">₹ ${fmtINR(price)}</td>
                            <td class="py-3 px-4 text-[#C82A2B] text-xs text-right font-black font-mono whitespace-nowrap align-top">₹ ${fmtINR(total)}</td>
                          </tr>
                        `;
          });
        }
      }

      // Separate Fabrics Supplied table (if present)
      let separateFabricsHtml = "";
      const sepFabrics = quote.metrics_summary?.separate_fabrics;
      if (Array.isArray(sepFabrics) && sepFabrics.length > 0) {
        const sepRows = sepFabrics
          .map((sf) => {
            const fab = fabricsList.find((f) => String(f.id) === String(sf.fabric_id));
            const fabName = formatPdfFabricName(fab);
            const meters = Number(sf.meters) || 0;
            const rate = Number(sf.rate) || 0;
            const total = meters * rate;
            return `
              <tr class="border-b border-gray-100">
                <td class="py-2.5 px-4 text-xs font-bold text-gray-800">${fabName}</td>
                <td class="py-2.5 px-4 text-xs text-right font-mono text-gray-700">${meters} m</td>
                <td class="py-2.5 px-4 text-xs text-right font-mono text-gray-700">₹ ${fmtINR(rate)}</td>
                <td class="py-2.5 px-4 text-xs text-right font-black font-mono text-[#C82A2B]">₹ ${fmtINR(total)}</td>
              </tr>
            `;
          })
          .join("");
        separateFabricsHtml = `
          <div class="avoid-break py-4">
            <p class="text-[9px] font-black text-gray-400 uppercase tracking-widest mb-3">Separate Fabric Materials Supplied</p>
            <div class="border border-gray-150 rounded-2xl overflow-hidden shadow-sm">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="bg-gray-50 border-b border-gray-150 text-[9px] font-black uppercase tracking-widest text-gray-500">
                    <th class="py-2.5 px-4">Fabric Details</th>
                    <th class="py-2.5 px-4 text-right whitespace-nowrap w-24">Meters</th>
                    <th class="py-2.5 px-4 text-right whitespace-nowrap w-32">Rate / Meter</th>
                    <th class="py-2.5 px-4 text-right whitespace-nowrap w-36">Total Price</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-100">${sepRows}</tbody>
              </table>
            </div>
          </div>
        `;
      }

      // Extra Charges & Discounts table (if present and non-zero)
      let extraChargesHtml = "";
      const extraCharges = Array.isArray(quote.metrics_summary?.extra_charges)
        ? quote.metrics_summary.extra_charges.filter((ec) => {
            const rawAmt = Number(ec.amount || ec.total || ((parseFloat(ec.quantity || 1) || 0) * (parseFloat(ec.rate || 0) || 0)));
            return rawAmt > 0;
          })
        : [];
      if (extraCharges.length > 0) {
        const ecRows = extraCharges
          .map((ec) => {
            const amt = Math.abs(Number(ec.amount || ec.total || ((parseFloat(ec.quantity || 1) || 0) * (parseFloat(ec.rate || 0) || 0))));
            const isDiscount = ec.charge_type === "discount" || String(ec.label || ec.name || "").toLowerCase().includes("discount");
            const title = ec.label || ec.name || ec.description || (isDiscount ? "Discount" : "Additional Charge");
            return `
              <tr class="border-b border-gray-100">
                <td class="py-2 px-4 text-xs font-bold ${isDiscount ? "text-emerald-800" : "text-gray-800"}">${title}</td>
                <td class="py-2 px-4 text-xs text-right font-black font-mono ${isDiscount ? "text-emerald-700" : "text-gray-900"}">${isDiscount ? `- ₹ ${fmtINR(amt)}` : `₹ ${fmtINR(amt)}`}</td>
              </tr>
            `;
          })
          .join("");
        extraChargesHtml = `
          <div class="avoid-break py-3">
            <p class="text-[9px] font-black text-gray-400 uppercase tracking-widest mb-2">Extra Charges & Discounts</p>
            <div class="border border-gray-150 rounded-2xl overflow-hidden shadow-sm max-w-md ml-auto">
              <table class="w-full text-left border-collapse">
                <tbody class="divide-y divide-gray-100">${ecRows}</tbody>
              </table>
            </div>
          </div>
        `;
      }

      const isTaxInclusive = Boolean(
        quote.is_tax_inclusive ?? quote.metrics_summary?.is_tax_inclusive,
      );

      const logoDataUri = getCompanyLogoDataUri();
      const logoMarkup = logoDataUri
        ? `<img src="${logoDataUri}" alt="${companySettings.company_name}" style="height: 44px; width: auto; object-fit: contain; border-radius: 8px;" />`
        : `<div class="w-10 h-10 rounded-xl bg-[#C82A2B] flex items-center justify-center text-white font-black text-lg">F</div>`;

      const compiledHtml = `
          <div class="mx-auto relative bg-white print-container">

            <!-- LETTERHEAD BRANDING -->
            <div class="avoid-break flex justify-between items-start border-b-2 border-gray-100 pb-4 gap-4">
              <div>
                <div class="flex items-center gap-2.5">
                  ${logoMarkup}
                   <span class="text-xl font-black italic tracking-tighter text-zinc-900 font-outfit">${companySettings.company_name.toUpperCase()}</span>
                </div>
                <p class="text-[9px] font-black uppercase tracking-[0.2em] text-[#C82A2B] mt-1.5 pl-0.5">Corporate Apparel & Sizing Specialists</p>
                <p class="text-[10px] text-gray-400 mt-2 font-medium">${companySettings.address}<br/>${companySettings.phone} | ${companySettings.email}</p>
              </div>

              <div class="text-right">
                <span class="px-3 py-1 bg-[#FFF1F1] text-[#C82A2B] font-black text-[9px] uppercase tracking-widest rounded-lg border border-[#C82A2B]/15 inline-block">
                  ${PRE_APPROVAL_STATUSES.includes(quote.status) ? "Draft Proposal" : "Proposal"}
                </span>
                <h1 class="text-xl font-black text-gray-800 mt-2 font-outfit">${quote.quotation_no}</h1>
                <p class="text-xs text-gray-500 font-bold mt-1">Date: ${dateStr}</p>
              </div>
            </div>

            <!-- CLIENT & TARGET INFO -->
            <div class="avoid-break grid grid-cols-2 gap-6 py-4 border-b border-gray-100 text-xs">
              <div>
                <p class="text-[9px] font-black text-gray-400 uppercase tracking-widest">Prepared For</p>
                <p class="text-sm font-black text-gray-800 mt-1">${quote.organizations?.name || "Customer"}</p>
                <p class="text-gray-500 mt-0.5 font-medium">Associated Uniform Contract Client</p>
              </div>
              <div class="text-right">
                <p class="text-[9px] font-black text-gray-400 uppercase tracking-widest">Expected Delivery Target</p>
                <p class="text-sm font-black text-[#C82A2B] mt-1">${deliveryDateStr}</p>
                <p class="text-gray-500 mt-0.5 font-medium">Est. Days: ${quote.production_days_estimate} Production Days</p>
              </div>
            </div>

            <!-- CUSTOM COVER LETTER SECTION -->
            ${quote.metrics_summary?.cover_letter
          ? `
              <div class="avoid-break py-6 border-b border-gray-100">
                <p class="text-[9px] font-black text-gray-400 uppercase tracking-widest mb-3">Letter of Proposal</p>
                <div class="text-xs text-gray-600 leading-relaxed font-medium whitespace-pre-line bg-gray-50/50 px-6 py-5 rounded-2xl border border-gray-150">${String(quote.metrics_summary.cover_letter).trim()}</div>
              </div>
            `
          : ""
        }

            <!-- SPECIFICATIONS TABLE -->
            <div class="${quote.metrics_summary?.cover_letter ? 'page-break-before ' : ''}py-4" ${quote.metrics_summary?.cover_letter ? 'style="page-break-before: always; break-before: page;"' : ''}>
              <p class="avoid-break text-[9px] font-black text-gray-400 uppercase tracking-widest mb-3">Quotation Product Specifications</p>
              <div class="border border-gray-150 rounded-2xl overflow-hidden shadow-sm">
                <table class="w-full text-left border-collapse" style="width: 100%;">
                  <thead>
                    <tr class="bg-gray-50 border-b border-gray-150 text-[9px] font-black uppercase tracking-widest text-gray-500">
                      <th class="py-3 px-4 text-center w-14 whitespace-nowrap">Sl. No.</th>
                      <th class="py-3 px-4">Item Name</th>
                      <th class="py-3 px-4 text-right whitespace-nowrap w-24">Qty</th>
                      <th class="py-3 px-4 text-right whitespace-nowrap w-32">Rate</th>
                      <th class="py-3 px-4 text-right whitespace-nowrap w-36">Total Price</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-gray-100 font-semibold">
                    ${itemsHtml}
                  </tbody>
                </table>
              </div>
            </div>

            ${separateFabricsHtml}
            ${extraChargesHtml}

            <!-- PRICING & GST COMPILATION -->
            <div class="avoid-break py-5 border-t border-gray-100 flex justify-end">
              <table style="width: 340px; border-collapse: collapse;" class="text-xs font-bold text-gray-500">
                <tbody>
                  <tr>
                    <td style="padding: 4px 0; text-align: left;">Subtotal (${isTaxInclusive ? 'Tax Inclusive' : 'Pre-Tax'}):</td>
                    <td style="padding: 4px 0; text-align: right;" class="font-mono text-gray-800 font-black">₹ ${fmtINR(subtotal)}</td>
                  </tr>
                  <tr style="border-bottom: 1px solid #f3f4f6;">
                    <td style="padding: 4px 0 8px 0; text-align: left;">GST Tax (${subtotal > 0 ? `${Math.round((gstValue / subtotal) * 1000) / 10}%` : `${gstRate}%`}):</td>
                    <td style="padding: 4px 0 8px 0; text-align: right;" class="font-mono text-red-500 font-black">₹ ${fmtINR(gstValue)}</td>
                  </tr>
                  <tr>
                    <td colspan="2" style="padding-top: 10px; text-align: right;">
                      <p class="text-[9px] font-black uppercase text-gray-400 tracking-wider">Total Contract Value (${isTaxInclusive ? 'Tax Incl.' : '+GST'})</p>
                      <p class="text-2xl font-black italic font-outfit text-[#C82A2B] mt-0.5">₹ ${fmtINR(finalValue)}</p>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <!-- BANK PAYMENT DETAILS -->
            <div class="avoid-break mt-4 p-5 bg-gray-50/50 border border-gray-150 rounded-2xl text-[10px] text-gray-600 font-semibold grid grid-cols-2 gap-4">
              <div>
                <p class="text-[8px] font-black text-gray-450 uppercase tracking-widest mb-2">Bank Transfer Details</p>
                <p><span class="text-gray-400">Bank Name:</span> ${companySettings.bank_name}</p>
                <p class="mt-1"><span class="text-gray-400">Account No:</span> <span class="font-mono text-gray-800 font-black">${companySettings.account_no}</span></p>
                <p class="mt-1"><span class="text-gray-400">Branch Name:</span> ${companySettings.branch_name}</p>
              </div>
              <div>
                <p class="text-[8px] font-black text-gray-450 uppercase tracking-widest mb-2">Alternative/UPI Payment</p>
                <p><span class="text-gray-400">IFSC Code:</span> <span class="font-mono text-gray-800 font-black">${companySettings.ifsc_code}</span></p>
                <p class="mt-1"><span class="text-gray-400">UPI Pay No:</span> <span class="font-mono text-[#C82A2B] font-black">${companySettings.upi_id}</span></p>
              </div>
            </div>

            <!-- PAYMENT QR CODE -->
            ${companySettings.qr_image
          ? `
            <div class="avoid-break mt-4 p-4 bg-white border border-gray-150 rounded-2xl flex flex-col items-center justify-center text-center">
              <p class="text-[8px] font-black text-gray-450 uppercase tracking-widest mb-2">Scan QR Code to Pay</p>
              <img src="${companySettings.qr_image}" alt="Payment QR Code" style="width: 120px; height: 120px; object-fit: contain;" />
            </div>
            `
          : ""
        }

            <!-- SIGNATURES BLOCK -->
            <div class="avoid-break grid grid-cols-2 gap-12 mt-6 pt-4 border-t border-gray-100 text-xs">
              <div class="space-y-8">
                <p class="text-[9px] font-black text-gray-400 uppercase tracking-widest">Authorized By</p>
                <div class="border-t border-gray-200 pt-3">
                  <p class="font-black text-gray-800">Forma Apparels Representative</p>
                  <p class="text-gray-400 text-[10px] font-medium mt-0.5">Title: Operations Desk Manager</p>
                </div>
              </div>
              <div class="space-y-8 text-right">
                <p class="text-[9px] font-black text-gray-400 uppercase tracking-widest">Accepted By</p>
                <div class="border-t border-gray-200 pt-3">
                  <p class="font-black text-gray-800">Client Signatory Authority</p>
                  <p class="text-gray-400 text-[10px] font-medium mt-0.5">Organization: ${quote.organizations?.name || "Customer"}</p>
                </div>
              </div>
            </div>

          </div>
        `;

      // Update database with dynamically compiled HTML to optimize future hits
      await supabase
        .from("quotations")
        .update({ pdf_html: compiledHtml })
        .eq("id", id);

      rawHtml = compiledHtml;
    }

    // Not yet cleared by BM + Ops: the customer's copy carries a NOT APPROVED watermark on every page
    const isDraftCopy = PRE_APPROVAL_STATUSES.includes(data.status);

    // Wrap the rawHtml in the automatic html2pdf downloader page
    const downloaderHtml = `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Downloading Proposal...</title>
        <script src="https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js"></script>
        <script src="https://cdn.tailwindcss.com"></script>
        <!-- Load premium fonts -->
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Outfit:wght@600;700;800&display=swap" rel="stylesheet">
        <style>
          #pdf-wrapper {
            position: absolute;
            left: -9999px;
            top: -9999px;
            width: 703px; /* printable A4 width: 210mm - 2 x 12mm margins = 186mm at 96 dpi */
          }
          #pdf-wrapper .print-container { padding: 0; border: 0; box-shadow: none; border-radius: 0; max-width: none; }
          #pdf-wrapper tr, #pdf-wrapper .avoid-break { break-inside: avoid; page-break-inside: avoid; }
          .page-break-before { page-break-before: always !important; break-before: page !important; }
          body {
            font-family: 'Inter', sans-serif;
          }
          h2 {
            font-family: 'Outfit', sans-serif;
          }
        </style>
      </head>
      <body class="bg-gray-50 flex items-center justify-center min-h-screen">
        
        <div id="loading-overlay" class="text-center p-8 bg-white rounded-3xl shadow-xl max-w-sm w-full mx-4 border border-gray-100">
          <div class="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-gradient-to-tr from-[#9E1B1D] to-[#C82A2B] text-white shadow-lg animate-pulse mb-6">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" class="w-8 h-8">
              <path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3" />
            </svg>
          </div>
          <h2 class="text-xl font-black text-zinc-900 tracking-tight">${isDraftCopy ? "Generating Draft Proposal PDF" : "Generating Proposal PDF"}</h2>
          <p class="text-xs text-gray-500 mt-2 leading-relaxed">${isDraftCopy
        ? "This is a draft for your review. It is not yet approved and is subject to change."
        : "Please wait, your official proposal document is compiling and will download automatically."}</p>
          
          <div class="mt-6 w-full bg-gray-100 rounded-full h-1.5 overflow-hidden">
            <div class="bg-[#C82A2B] h-1.5 rounded-full animate-shimmer" style="width: 70%;"></div>
          </div>
        </div>

        <div id="pdf-wrapper">
          ${rawHtml}
        </div>

        <script>
          const style = document.createElement('style');
          style.innerHTML = \`
            @keyframes shimmer {
              0% { background-position: -200% 0; }
              100% { background-position: 200% 0; }
            }
            .animate-shimmer {
              background-image: linear-gradient(90deg, #C82A2B 0%, #9E1B1D 50%, #C82A2B 100%);
              background-size: 200% 100%;
              animation: shimmer 1.5s infinite linear;
            }
          \`;
          document.head.appendChild(style);

          window.addEventListener('load', async function() {
            // Wait for web fonts so text is measured and drawn with the right font
            try { await document.fonts.ready; } catch (e) {}
            const wrapper = document.getElementById('pdf-wrapper');
            let element = wrapper.querySelector('.print-container');
            if (!element) {
              element = wrapper;
            }
            
            // Remove print toolbar/no-print elements if present
            const noPrintElements = element.querySelectorAll('.no-print');
            noPrintElements.forEach(el => el.remove());

            const isDraftCopy = ${isDraftCopy ? "true" : "false"};
            // Draft (not BM + Ops approved): header note on the document
            if (isDraftCopy) {
              const note = document.createElement('div');
              note.textContent = 'DRAFT - NOT APPROVED. This proposal has not been approved yet and is subject to change.';
              note.style.cssText = 'background:#FFF1F1;color:#B91C1C;border:1px solid #FCA5A5;border-radius:8px;font:700 11px Inter,sans-serif;letter-spacing:.04em;text-align:center;padding:7px 8px;margin-bottom:14px;';
              element.insertBefore(note, element.firstChild);
            }

            const opt = {
              margin:       [12, 12, 14, 12], // mm: top, left, bottom, right
              filename:     '${isDraftCopy ? "DRAFT_NOT_APPROVED_" : ""}Proposal_${String(data.quotation_no || "QT-" + id).replace(/[^A-Za-z0-9-]+/g, "_")}.pdf',
              image:        { type: 'jpeg', quality: 0.98 },
              html2canvas:  { scale: 2, useCORS: true, logging: false },
              jsPDF:        { unit: 'mm', format: 'a4', orientation: 'portrait' },
              // Never split a table row or a section across pages, and break before .page-break-before
              pagebreak:    { mode: ['css', 'legacy'], avoid: ['tr', '.avoid-break'], before: '.page-break-before' }
            };

            // Stamp each finished page: the NOT APPROVED watermark sits centred on the page diagonal,
            // whole and visible on every page (also on pages with little content); plus page numbers.
            const stampPages = (pdf) => {
              const pages = pdf.internal.getNumberOfPages();
              const W = pdf.internal.pageSize.getWidth();
              const H = pdf.internal.pageSize.getHeight();
              for (let p = 1; p <= pages; p++) {
                pdf.setPage(p);
                if (isDraftCopy) {
                  const angle = Math.atan2(H, W) * 180 / Math.PI; // bottom-left to top-right
                  const rad = angle * Math.PI / 180;
                  const label = 'NOT APPROVED';
                  pdf.setFont('helvetica', 'bold');
                  let size = 80;
                  pdf.setFontSize(size);
                  const maxW = Math.hypot(W, H) * 0.72;
                  let w = pdf.getTextWidth(label);
                  if (w > maxW) { size = size * maxW / w; pdf.setFontSize(size); w = pdf.getTextWidth(label); }
                  const capH = size * 0.3528 * 0.7; // font size in mm x cap height
                  // Start point so the text's centre lands on the page centre
                  const cx = W / 2, cy = H / 2;
                  const x = cx - (w / 2) * Math.cos(rad) + (capH / 2) * Math.sin(rad);
                  const y = cy + (w / 2) * Math.sin(rad) + (capH / 2) * Math.cos(rad);
                  pdf.saveGraphicsState();
                  if (pdf.GState) pdf.setGState(new pdf.GState({ opacity: 0.14 }));
                  pdf.setTextColor(200, 42, 43);
                  pdf.text(label, x, y, { angle });
                  pdf.restoreGraphicsState();
                }
                pdf.setFont('helvetica', 'normal');
                pdf.setFontSize(8);
                pdf.setTextColor(150, 150, 150);
                pdf.text('Page ' + p + ' of ' + pages, W / 2, H - 6, { align: 'center' });
              }
            };

            html2pdf().set(opt).from(element).toPdf().get('pdf').then(stampPages).save().then(() => {
              const overlay = document.getElementById('loading-overlay');
              overlay.innerHTML = \`
                <div class="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-green-500 text-white shadow-lg mb-6">
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="3" stroke="currentColor" class="w-8 h-8">
                    <path stroke-linecap="round" stroke-linejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                  </svg>
                </div>
                <h2 class="text-xl font-black text-gray-800 tracking-tight">Download Complete!</h2>
                <p class="text-xs text-gray-500 mt-2 font-medium">You can close this window now.</p>
                <button onclick="window.close()" class="mt-6 w-full py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold rounded-xl transition-all border border-gray-200">
                  Close Window
                </button>
              \`;
            }).catch(err => {
              console.error(err);
              const overlay = document.getElementById('loading-overlay');
              overlay.innerHTML = \`
                <div class="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-red-500 text-white shadow-lg mb-6">
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" class="w-8 h-8">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m9-.75a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 3.75h.008v.008H12v-.008Z" />
                  </svg>
                </div>
                <h2 class="text-xl font-black text-red-600 tracking-tight">Download Failed</h2>
                <p class="text-xs text-gray-500 mt-2 leading-relaxed">We had trouble compiling the PDF. Please print/save it manually using your browser (Ctrl+P).</p>
              \`;
            });
          });
        </script>
      </body>
      </html>
        `;

    res.setHeader("Content-Type", "text/html");
    res.send(downloaderHtml);
  } catch (err) {
    res.status(500).send("Error retrieving proposal PDF: " + err.message);
  }
};

exports.listGroupDesignCombinations = async (req, res) => {
  try {
    const { data: groupDesigns, error: gdError } = await supabase
      .from("group_design_numbers")
      .select("id, code, name, description");

    if (gdError) throw gdError;

    const { data: mappings, error: mapError } = await supabase.from(
      "group_design_mappings",
    ).select(`
                parent_id,
                child_id,
                remarks,
                design_numbers:child_id(id, code)
            `);

    if (mapError) throw mapError;

    const { data: products, error: prodError } = await supabase.from("products")
      .select(`
                *,
                product_types(id, name)
            `);

    if (prodError) throw prodError;

    const { data: variants, error: varError } = await supabase.from(
      "product_design_variants",
    ).select(`
                *,
                design_numbers(id, code)
            `);

    if (varError) throw varError;

    // Group mappings by parent_id
    const mappingsByParent = {};
    (mappings || []).forEach((m) => {
      if (!mappingsByParent[m.parent_id]) {
        mappingsByParent[m.parent_id] = [];
      }
      mappingsByParent[m.parent_id].push({
        child_id: m.child_id,
        remarks: m.remarks || "",
        design_code: m.design_numbers?.code || "DNS-xxxx",
      });
    });

    // Format product records to have design_number field
    const formattedProducts = (products || []).map((p) => ({
      ...p,
      design_number: p.design_number_ref?.code || null,
      design_number_id: p.design_number_ref?.id || null,
      design_number_ref: undefined,
    }));

    const results = (groupDesigns || []).map((gd) => {
      const childItems = mappingsByParent[gd.id] || [];
      const items = childItems.map((item) => {
        const variant = (variants || []).find(
          (v) => v.design_number_id === item.child_id,
        );
        let product = null;
        let buttonId = null;
        let buttonCount = null;
        let threadId = null;
        let threadCount = null;

        if (variant) {
          product = formattedProducts.find((p) => p.id === variant.product_id);
          buttonId = variant.button_id;
          buttonCount = variant.button_count;
          threadId = variant.thread_id;
          threadCount = variant.thread_count;
        } else {
          product = formattedProducts.find(
            (p) => p.design_number_id === item.child_id,
          );
          if (product) {
            buttonId = product.button_id;
            buttonCount = product.button_count;
            threadId = product.thread_id;
            threadCount = product.thread_count;
          }
        }

        return {
          design_number_id: item.child_id,
          design_number: item.design_code,
          remarks: item.remarks,
          product_id: product ? product.id : null,
          name: product ? product.name : "Unregistered Product",
          art_number: product ? product.art_number : "—",
          main_fabric: product ? product.main_fabric : null,
          main_fabric_id: product ? product.main_fabric_id : null,
          sam_value: product ? product.sam_value : null,
          button_id: buttonId,
          button_count: buttonCount,
          thread_id: threadId,
          thread_count: threadCount,
        };
      });
      return {
        id: gd.id,
        code: gd.code,
        name: gd.name || gd.code,
        description: gd.description || "",
        products: items,
      };
    });

    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.updateGroupDesignCombination = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, products } = req.body;

    let targetParentId = parseInt(id, 10);
    if (products && Array.isArray(products) && products.length > 0) {
      const newDesignCodes = products
        .map((p) => p.design_number)
        .filter(Boolean);
      const resolvedParentId =
        await findOrCreateGroupDesignNumber(newDesignCodes);

      if (resolvedParentId && resolvedParentId !== targetParentId) {
        // Redirect quotations pointing to the old combination to the new resolved one
        await supabase
          .from("quotations")
          .update({ group_design_number_id: resolvedParentId })
          .eq("group_design_number_id", targetParentId);

        // Clear new parent's mappings to prevent conflict before overwrite
        await supabase
          .from("group_design_mappings")
          .delete()
          .eq("parent_id", resolvedParentId);

        // Delete old mappings
        await supabase
          .from("group_design_mappings")
          .delete()
          .eq("parent_id", targetParentId);

        // Delete old unused group design number record
        await supabase
          .from("group_design_numbers")
          .delete()
          .eq("id", targetParentId);

        targetParentId = resolvedParentId;
      }
    }

    // Update group design details for the resolved parent
    const { error: gdError } = await supabase
      .from("group_design_numbers")
      .update({ name, description })
      .eq("id", targetParentId);

    if (gdError) throw gdError;

    // Re-create mappings under the resolved parent ID
    if (products && Array.isArray(products)) {
      await supabase
        .from("group_design_mappings")
        .delete()
        .eq("parent_id", targetParentId);

      const mappingsToInsert = products.map((prod) => ({
        parent_id: targetParentId,
        child_id: parseInt(prod.design_number_id, 10),
        remarks: prod.remarks || "",
      }));

      const { error: insError } = await supabase
        .from("group_design_mappings")
        .insert(mappingsToInsert);

      if (insError) throw insError;
    }

    res.json({ success: true, groupDesignId: targetParentId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.listDesignNumbers = async (req, res) => {
  try {
    const { data: designNumbers, error: dnError } = await supabase
      .from("design_numbers")
      .select("*")
      .order("code", { ascending: true });

    if (dnError) throw dnError;

    // Fetch products
    const { data: products, error: prodError } = await supabase
      .from("products")
      .select(
        "id, name, art_number, sam_value, design_number_id, class_fabric_consumption, materials, category, gender",
      );

    if (prodError) throw prodError;

    // Fetch product variants
    const { data: variants, error: varError } = await supabase.from(
      "product_design_variants",
    ).select(`
                id,
                product_id,
                design_number_id,
                button_id,
                button_count,
                thread_id,
                thread_count,
                material_combination
            `);

    if (varError) throw varError;

    const results = (designNumbers || []).map((dn) => {
      let spec = null;

      // 1. Check if dn directly contains the specification details (or serialized in material_combination)
      let dnCombination = null;
      if (dn.material_combination) {
        try {
          dnCombination = JSON.parse(dn.material_combination);
        } catch (e) { }
      }

      const effectiveProdId = dn.product_id || dnCombination?.product_id || null;
      const effectiveArt = dn.art_number || dnCombination?.art_number || null;
      const effectiveFabId = dn.fabric_id || dnCombination?.fabric_id || null;
      const effectiveAtt1 = dn.attachment_fabric1_id || dnCombination?.attachment_fabric1_id || null;
      const effectiveAtt2 = dn.attachment_fabric2_id || dnCombination?.attachment_fabric2_id || null;
      const effectiveTrims = Array.isArray(dn.trims) && dn.trims.length > 0 ? dn.trims : (dnCombination?.trims || []);

      if (effectiveArt || effectiveFabId || effectiveProdId || effectiveTrims.length > 0) {
        const prod = (products || []).find(
          (p) => (effectiveProdId && p.id === effectiveProdId) || (effectiveArt && p.art_number === effectiveArt)
        );
        const trimsArr = Array.isArray(effectiveTrims) ? effectiveTrims : [];
        const btnTrim = trimsArr.find(t => t.trim_id && (String(t.trim_id).toLowerCase().includes('btn') || String(t.trim_id).length === 36));
        const thrTrim = trimsArr.find(t => t.trim_id && String(t.trim_id).toLowerCase().includes('thr'));

        spec = {
          product_id: effectiveProdId || prod?.id || null,
          product_name: prod?.name || dnCombination?.product_name || dn.name || "Product Pattern",
          art_number: effectiveArt || prod?.art_number || "—",
          main_fabric_id: effectiveFabId || null,
          attachment_fabric1_id: effectiveAtt1 || null,
          attachment_fabric2_id: effectiveAtt2 || null,
          main_fabric_meters: "1.25",
          sam_value: prod?.sam_value || null,
          button_id: btnTrim?.trim_id || null,
          button_count: btnTrim?.count ? Number(btnTrim.count) : 0,
          thread_id: thrTrim?.trim_id || null,
          thread_count: thrTrim?.count ? Number(thrTrim.count) : 0,
          trims: trimsArr,
          type: "Design Variant",
        };
      }

      // Find if it's a main product design
      const mainProduct = (products || []).find(
        (p) => p.design_number_id === dn.id,
      );

      // Find if it's a variant design
      const variant = (variants || []).find(
        (v) => v.design_number_id === dn.id,
      );

      if (!spec) {
        if (mainProduct) {
          const consumption = mainProduct.class_fabric_consumption || {};
          let mainFabricMeters = consumption._base_main_fabric;
          if (!mainFabricMeters && mainProduct.materials) {
            const match = mainProduct.materials.match(
              /\[MainFabricMeters:\s*([\d\.]+)\]/,
            );
            if (match) mainFabricMeters = match[1];
          }

          const buttonTrim = (consumption._base_trims || []).find(
            (t) =>
              t.category === "Buttons" ||
              (t.name && t.name.toLowerCase().includes("button")),
          );
          const threadTrim = (consumption._base_trims || []).find(
            (t) =>
              t.category === "Sewing Thread" ||
              (t.name && t.name.toLowerCase().includes("thread")),
          );

          spec = {
            product_id: mainProduct.id,
            product_name: mainProduct.name,
            art_number: mainProduct.art_number || "—",
            main_fabric_id: consumption._base_main_fabric_id || null,
            main_fabric_meters: mainFabricMeters || "1.25",
            sam_value: mainProduct.sam_value,
            button_id: buttonTrim?.id || null,
            button_count: buttonTrim ? Number(buttonTrim.count) || 0 : 0,
            thread_id: threadTrim?.id || null,
            thread_count: threadTrim ? Number(threadTrim.count) || 0 : 0,
            type: "Main Product",
          };
        } else if (variant) {
          const parentProduct = (products || []).find(
            (p) => p.id === variant.product_id,
          );
          let varComb = null;
          if (variant.material_combination) {
            try { varComb = JSON.parse(variant.material_combination); } catch (e) { }
          }
          const parentConsumption = parentProduct
            ? parentProduct.class_fabric_consumption || {}
            : {};
          let parentMainFabric = parentConsumption._base_main_fabric;
          if (!parentMainFabric && parentProduct && parentProduct.materials) {
            const match = parentProduct.materials.match(
              /\[MainFabricMeters:\s*([\d\.]+)\]/,
            );
            if (match) parentMainFabric = match[1];
          }

          spec = {
            product_id: variant.product_id,
            product_name: parentProduct
              ? parentProduct.name
              : (varComb?.product_name || "Unregistered Product"),
            art_number: parentProduct ? parentProduct.art_number : (varComb?.art_number || "—"),
            main_fabric_id: varComb?.fabric_id || parentConsumption._base_main_fabric_id || null,
            attachment_fabric1_id: varComb?.attachment_fabric1_id || null,
            attachment_fabric2_id: varComb?.attachment_fabric2_id || null,
            main_fabric_meters: parentMainFabric || "1.25",
            sam_value: parentProduct ? parentProduct.sam_value : null,
            button_id: variant.button_id,
            button_count: variant.button_count || 0,
            thread_id: variant.thread_id,
            thread_count: variant.thread_count || 0,
            trims: varComb?.trims || [],
            type: "Variant",
          };
        }
      }

      return {
        id: dn.id,
        code: dn.code,
        name:
          dn.name ||
          (spec?.product_name ? `${spec.product_name} (${dn.code})` : dn.code),
        description: dn.description || "",
        created_at: dn.created_at,
        spec: spec,
      };
    });

    res.json(results);
  } catch (err) {
    console.error("[QuotationController] listDesignNumbers error:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.updateDesignNumber = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description } = req.body;

    const { error } = await supabase
      .from("design_numbers")
      .update({ name, description })
      .eq("id", id);

    if (error) throw error;

    res.json({ success: true, designNumberId: id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Preview / Resolve design number based on product + fabrics + trims combination
exports.resolveDesignNumber = async (req, res) => {
  try {
    const item = req.body;
    const dryRun = req.query.dryRun === "true" || req.body.dryRun === true;
    const result = await resolveOrCreateQuotationItemDesignNumber(item, {
      dryRun,
    });
    res.json({
      success: true,
      ...result,
      design_number: result.designNumber || result.design_number || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Log follow-up activity on quotation
exports.logQuotationFollowUp = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      outcome,
      response_type,
      responseType,
      remarks,
      text,
      next_followup_date,
      nextFollowUpDate
    } = req.body;

    const note = (remarks || text || '').toString().trim();
    if (!note) {
      return res.status(400).json({ error: 'Follow-up remarks are required' });
    }

    const { data: quotation, error: fetchErr } = await supabase
      .from('quotations')
      .select('id, quotation_no, status, metrics_summary, organization_id, lead_id')
      .eq('id', id)
      .single();

    if (fetchErr || !quotation) {
      return res.status(404).json({ error: 'Quotation not found' });
    }

    const followUpOutcome = response_type || responseType || outcome || 'held';
    let targetStatus = quotation.status;
    const outcomeLower = String(followUpOutcome).toLowerCase();
    // A manual note sends a label (e.g. "Manual Note") as outcome, different from response_type
    const isManualNote = Boolean(outcome) && String(outcome).toLowerCase() !== String(response_type || responseType || outcome).toLowerCase();
    // The customer's response changes the status only once the approved quote was sent to them.
    // Before that (draft shared early) it is recorded as a manual log and the status stays as it is.
    const isDecisionStage = quotation.status === 'Pending Customer Approval';
    const appliesDecision = isDecisionStage && !isManualNote;
    const isCustomerRevision = appliesDecision && (outcomeLower.includes('revision') || outcomeLower === 'needs_revision');

    if (appliesDecision) {
      if (outcomeLower === 'rejected' || outcomeLower === 'negative') {
        targetStatus = 'Rejected';
      } else if (outcomeLower === 'approved' || outcomeLower === 'positive') {
        targetStatus = 'Approved';
      } else if (isCustomerRevision) {
        targetStatus = 'Revision Requested';
      }
    }
    // "Hold" (customer undecided) is logged as a follow-up; the quote stays Pending Customer Approval.
    // (The status is no longer taken from the request body: it follows the rules above.)

    const authorName = req.user?.fullName || req.user?.full_name || req.user?.email || 'Sales Representative';
    const now = new Date();
    const newFollowUp = {
      id: Date.now(),
      created_at: now.toISOString(),
      date: now.toLocaleDateString('en-IN', { year: 'numeric', month: 'short', day: 'numeric' }),
      time: now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }),
      response_type: isCustomerRevision ? 'revision_requested' : followUpOutcome,
      outcome: isCustomerRevision ? 'revision_requested' : (isManualNote ? outcome : followUpOutcome),
      remarks: note,
      next_followup_date: next_followup_date || nextFollowUpDate || null,
      // Logged before BM + Ops approval: kept as a manual record, status not changed
      manual_log: !appliesDecision,
      quote_status_at_log: quotation.status,
      author: {
        name: authorName,
        email: req.user?.email || null,
        role: req.user?.role || 'Staff'
      }
    };

    const curFollowups = Array.isArray(quotation.metrics_summary?.followups)
      ? quotation.metrics_summary.followups
      : [];
    const updatedMetrics = {
      ...(quotation.metrics_summary || {}),
      followups: [newFollowUp, ...curFollowups],
      last_followup: newFollowUp,
      last_followup_at: now.toISOString(),
      customer_status: appliesDecision ? targetStatus : (quotation.metrics_summary?.customer_status || null),
      ...(isCustomerRevision ? {
        needs_revision: true,
        customer_revision_reason: note,
        customer_revision_requested_at: now.toISOString(),
        customer_revision_requested_by: authorName
      } : {})
    };

    const { data: updatedQuote, error: updateErr } = await supabase
      .from('quotations')
      .update({
        metrics_summary: updatedMetrics,
        status: targetStatus,
        updated_at: now.toISOString()
      })
      .eq('id', id)
      .select('id, quotation_no, status, metrics_summary, organization_id')
      .single();

    if (updateErr) {
      return res.status(500).json({ error: 'Failed to update quotation with follow-up' });
    }

    // Auto-advance linked lead to Deals (SO Draft) upon customer approval
    if (targetStatus === 'Approved' && quotation.organization_id) {
      try {
        let { data: matchedLeads } = await supabase
          .from("leads")
          .select("id, status, remarks")
          .eq("organization_id", quotation.organization_id);

        if (!matchedLeads || matchedLeads.length === 0) {
          const { data: org } = await supabase
            .from("organizations")
            .select("name")
            .eq("id", quotation.organization_id)
            .maybeSingle();

          if (org && org.name) {
            const { data: leadsByName } = await supabase
              .from("leads")
              .select("id, status, remarks")
              .ilike("name", org.name.trim());
            matchedLeads = leadsByName;
          }
        }

        if (matchedLeads && matchedLeads.length > 0) {
          const dateStr = now.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
          const timeStr = now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });

          for (const ml of matchedLeads) {
            if (ml.status !== "SO Converted Deals" && ml.status !== "Deals") {
              let curRemarks = Array.isArray(ml.remarks) ? [...ml.remarks] : [];
              curRemarks.push({
                date: dateStr,
                time: timeStr,
                text: `Quotation #${quotation.quotation_no || id} approved by customer. Advanced to Deals as SO Draft.`,
                stage: "Deals",
                response_type: "positive",
                author: {
                  name: authorName,
                  role: "Commercial"
                }
              });

              await supabase
                .from("leads")
                .update({
                  status: "Deals",
                  remarks: curRemarks,
                  updated_at: new Date()
                })
                .eq("id", ml.id);

              await supabase.from("lead_stage_history").insert([{
                lead_id: ml.id,
                stage: "Deals",
                transition_reason: `Quotation #${quotation.quotation_no || id} approved by customer (SO Draft)`
              }]).then(() => { }, () => { });
            }
          }
        }
      } catch (leadAdvErr) {
        console.warn("Could not auto-advance lead to Deals upon Customer approval:", leadAdvErr.message);
      }
    }

    // Also mirror to active lead if organization_id matches
    if (quotation.organization_id) {
      try {
        let { data: leads } = await supabase
          .from('leads')
          .select('id, status, remarks')
          .eq('organization_id', quotation.organization_id);

        if (!leads || leads.length === 0) {
          const { data: org } = await supabase
            .from('organizations')
            .select('name')
            .eq('id', quotation.organization_id)
            .maybeSingle();

          if (org && org.name) {
            const { data: leadsByName } = await supabase
              .from('leads')
              .select('id, status, remarks')
              .ilike('name', org.name.trim());
            leads = leadsByName;
          }
        }

        if (leads && leads.length > 0) {
          for (const lead of leads) {
            // lead_activities columns only (quote reference goes in metadata; performed_by is the employee id)
            const { error: fActErr } = await supabase.from('lead_activities').insert([{
              lead_id: lead.id,
              stage: 'Quotations',
              activity_type: isCustomerRevision ? `Customer Revision Requested: #${quotation.quotation_no}` : 'Quotation Follow-up',
              response_type: isCustomerRevision ? 'Revision Requested' : followUpOutcome,
              outcome: isCustomerRevision ? 'revision_requested' : followUpOutcome,
              notes: `[Quote #${quotation.quotation_no}] ${note}`,
              performed_by: toSafeInt(req.user?.employeeRecordId),
              performed_by_name: authorName,
              performed_by_emp_id: req.user?.employeeId || null,
              performed_by_designation: req.user?.designation || req.user?.role || null,
              performed_by_dept: req.user?.department || null,
              metadata: { quotation_id: quotation.id, quotation_no: quotation.quotation_no, branch_name: req.user?.branchName || null },
              created_at: now.toISOString()
            }]);
            if (fActErr) console.warn('[logQuotationFollowUp] lead activity log not saved:', fActErr.message);

            if (isCustomerRevision) {
              let curRemarks = Array.isArray(lead.remarks) ? [...lead.remarks] : [];
              curRemarks.push({
                date: now.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }),
                time: now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }),
                text: `Customer requested revision on Quotation #${quotation.quotation_no || id}: ${note}`,
                stage: "Quotations",
                response_type: "revision_requested",
                author: {
                  name: authorName,
                  role: "Commercial"
                }
              });
              await supabase.from('leads').update({
                remarks: curRemarks,
                updated_at: new Date()
              }).eq('id', lead.id);
            }
          }
        }
      } catch (mirrorErr) {
        console.warn('Could not mirror quotation follow-up to lead activities:', mirrorErr.message);
      }
    }

    // Customer decision (Log Decision form sends the same value as outcome and response_type);
    // manual notes send a label like "Manual Note" as outcome and are not alerted
    const decision = isCustomerRevision ? 'revision_requested' : outcomeLower;
    const sameAsOutcome = String(outcome || '').toLowerCase() === String(response_type || responseType || '').toLowerCase();
    if (appliesDecision && sameAsOutcome && ['approved', 'rejected', 'held', 'revision_requested'].includes(decision)) {
      await notifyQuoteEvent(req, id, 'quote_customer_decision', { decision, remarks: note });
    }

    return res.json({
      success: true,
      message: 'Follow-up recorded successfully',
      data: updatedQuote
    });
  } catch (err) {
    console.error('[quotationController.logQuotationFollowUp] Error:', err);
    return res.status(500).json({ error: 'Internal server error logging follow-up' });
  }
};

// -------------------------------------------------------------
// SALES ORDER DEALS LIFECYCLE WORKFLOW
// -------------------------------------------------------------

// 1. Save branch remarks against each quotation item (supports blank remarks to shift directly to SO Draft)
exports.saveDealItemRemarks = async (req, res) => {
  try {
    const { id } = req.params;
    const item_remarks = (req.body && typeof req.body.item_remarks === 'object' && req.body.item_remarks !== null)
      ? req.body.item_remarks
      : {};

    const { data: quotation, error: fetchErr } = await supabase
      .from('quotations')
      .select('id, quotation_no, status, metrics_summary, organization_id, lead_id')
      .eq('id', id)
      .single();

    if (fetchErr || !quotation) {
      return res.status(404).json({ error: 'Quotation not found' });
    }

    const existingMetrics = quotation.metrics_summary || {};
    const currentStage = existingMetrics.so_deal_stage || 'NEW_DEALS';

    // If already submitted to BM or later, editing is locked!
    if (['PENDING_BM_APPROVAL', 'SO_APPROVED', 'PENDING_CORP_APPROVAL', 'CORP_APPROVED'].includes(currentStage)) {
      return res.status(400).json({
        error: 'Deal has been submitted to Branch Manager and cannot be edited.'
      });
    }

    const mergedItemRemarks = {
      ...(existingMetrics.item_remarks || {}),
      ...item_remarks
    };

    const authorName = req.user?.fullName || req.user?.full_name || req.user?.email || 'Branch User';
    const now = new Date().toISOString();

    const updatedMeta = {
      ...(existingMetrics.so_deal_meta || {}),
      remarks_saved_at: now,
      remarks_saved_by: req.user?.id || null,
      remarks_saved_by_name: authorName
    };

    const updatedMetrics = {
      ...existingMetrics,
      item_remarks: mergedItemRemarks,
      so_deal_stage: 'SO_DRAFT', // Transitions to SO Draft upon saving remarks
      so_deal_meta: updatedMeta
    };

    const { data: updatedQuote, error: updateErr } = await supabase
      .from('quotations')
      .update({ metrics_summary: updatedMetrics, updated_at: now })
      .eq('id', id)
      .select('id, quotation_no, status, metrics_summary')
      .single();

    if (updateErr) {
      return res.status(500).json({ error: 'Failed to update quotation with item remarks' });
    }

    // Ensure linked lead(s) are advanced to 'Deals' if still at an earlier stage
    try {
      let matchedLeads = [];
      if (quotation.lead_id) {
        const { data: leadById } = await supabase
          .from('leads')
          .select('id, status')
          .eq('id', quotation.lead_id);
        if (leadById) matchedLeads = leadById;
      } else if (quotation.organization_id) {
        const { data: leadsByOrg } = await supabase
          .from('leads')
          .select('id, status')
          .eq('organization_id', quotation.organization_id);
        if (leadsByOrg) matchedLeads = leadsByOrg;
      }

      for (const ml of matchedLeads) {
        if (ml.status !== 'SO Converted Deals' && ml.status !== 'SO Converted' && ml.status !== 'Deals') {
          await supabase
            .from('leads')
            .update({ status: 'Deals', updated_at: now })
            .eq('id', ml.id);
        }
      }
    } catch (leadSyncErr) {
      console.warn('[saveDealItemRemarks] Lead stage sync warning:', leadSyncErr.message);
    }

    return res.json({
      success: true,
      message: 'Item remarks saved successfully. Deal is now in Draft stage.',
      data: updatedQuote
    });
  } catch (err) {
    console.error('[quotationController.saveDealItemRemarks] Error:', err);
    return res.status(500).json({ error: 'Internal server error saving item remarks' });
  }
};

// 2. Branch submits SO Draft to Branch Manager for approval
exports.submitSoToBm = async (req, res) => {
  try {
    const { id } = req.params;

    const { data: quotation, error: fetchErr } = await supabase
      .from('quotations')
      .select('id, quotation_no, status, metrics_summary, organization_id, lead_id')
      .eq('id', id)
      .single();

    if (fetchErr || !quotation) {
      return res.status(404).json({ error: 'Quotation not found' });
    }

    const existingMetrics = quotation.metrics_summary || {};
    const currentStage = existingMetrics.so_deal_stage || 'NEW_DEALS';

    if (['PENDING_BM_APPROVAL', 'SO_APPROVED', 'PENDING_CORP_APPROVAL', 'CORP_APPROVED'].includes(currentStage)) {
      return res.status(400).json({
        error: 'Deal has already been submitted to Branch Manager and is locked.'
      });
    }

    const authorName = req.user?.fullName || req.user?.full_name || req.user?.email || 'Branch User';
    const now = new Date().toISOString();

    const updatedMeta = {
      ...(existingMetrics.so_deal_meta || {}),
      submitted_to_bm_at: now,
      submitted_to_bm_by: req.user?.id || null,
      submitted_to_bm_by_name: authorName
    };

    const updatedMetrics = {
      ...existingMetrics,
      so_deal_stage: 'PENDING_BM_APPROVAL',
      so_deal_meta: updatedMeta
    };

    const { data: updatedQuote, error: updateErr } = await supabase
      .from('quotations')
      .update({ metrics_summary: updatedMetrics, updated_at: now })
      .eq('id', id)
      .select('id, quotation_no, status, metrics_summary')
      .single();

    if (updateErr) {
      return res.status(500).json({ error: 'Failed to submit deal to Branch Manager' });
    }

    await notifyQuoteEvent(req, id, 'deal_submitted_bm');
    return res.json({
      success: true,
      message: 'Deal submitted to Branch Manager for approval. It is now locked from branch editing.',
      data: updatedQuote
    });
  } catch (err) {
    console.error('[quotationController.submitSoToBm] Error:', err);
    return res.status(500).json({ error: 'Internal server error submitting to Branch Manager' });
  }
};

// 3. Branch Manager approves SO Draft -> SO Approved Deals
exports.bmApproveSo = async (req, res) => {
  try {
    const { id } = req.params;
    const { bm_notes } = req.body;

    const { data: quotation, error: fetchErr } = await supabase
      .from('quotations')
      .select('id, quotation_no, status, metrics_summary, organization_id, lead_id')
      .eq('id', id)
      .single();

    if (fetchErr || !quotation) {
      return res.status(404).json({ error: 'Quotation not found' });
    }

    const existingMetrics = quotation.metrics_summary || {};
    const authorName = req.user?.fullName || req.user?.full_name || req.user?.email || 'Branch Manager';
    const now = new Date().toISOString();

    const updatedMeta = {
      ...(existingMetrics.so_deal_meta || {}),
      bm_approved_at: now,
      bm_approved_by: req.user?.id || null,
      bm_approved_by_name: authorName,
      bm_notes: bm_notes || null
    };

    const updatedMetrics = {
      ...existingMetrics,
      so_deal_stage: 'SO_APPROVED',
      so_deal_meta: updatedMeta
    };

    const { data: updatedQuote, error: updateErr } = await supabase
      .from('quotations')
      .update({ metrics_summary: updatedMetrics, updated_at: now })
      .eq('id', id)
      .select('id, quotation_no, status, metrics_summary')
      .single();

    if (updateErr) {
      return res.status(500).json({ error: 'Failed to approve deal by Branch Manager' });
    }

    await notifyQuoteEvent(req, id, 'deal_bm_approved');
    return res.json({
      success: true,
      message: 'Deal approved by Branch Manager. Returned to marketing staff to submit to Corporate for final approval.',
      data: updatedQuote
    });
  } catch (err) {
    console.error('[quotationController.bmApproveSo] Error:', err);
    return res.status(500).json({ error: 'Internal server error during Branch Manager approval' });
  }
};

// 4. Marketing staff submits BM Approved SO Deal to Corporate
exports.submitSoToCorporate = async (req, res) => {
  try {
    const { id } = req.params;

    const { data: quotation, error: fetchErr } = await supabase
      .from('quotations')
      .select('id, quotation_no, status, metrics_summary, organization_id, lead_id')
      .eq('id', id)
      .single();

    if (fetchErr || !quotation) {
      return res.status(404).json({ error: 'Quotation not found' });
    }

    const existingMetrics = quotation.metrics_summary || {};
    const authorName = req.user?.fullName || req.user?.full_name || req.user?.email || 'Marketing Staff';
    const now = new Date().toISOString();

    const updatedMeta = {
      ...(existingMetrics.so_deal_meta || {}),
      submitted_to_corp_at: now,
      submitted_to_corp_by: req.user?.id || null,
      submitted_to_corp_by_name: authorName
    };

    const updatedMetrics = {
      ...existingMetrics,
      so_deal_stage: 'PENDING_CORP_APPROVAL',
      so_deal_meta: updatedMeta
    };

    const { data: updatedQuote, error: updateErr } = await supabase
      .from('quotations')
      .update({ metrics_summary: updatedMetrics, updated_at: now })
      .eq('id', id)
      .select('id, quotation_no, status, metrics_summary')
      .single();

    if (updateErr) {
      return res.status(500).json({ error: 'Failed to submit deal to Corporate' });
    }

    await notifyQuoteEvent(req, id, 'deal_submitted_hq');
    return res.json({
      success: true,
      message: 'Deal submitted to Corporate for final approval.',
      data: updatedQuote
    });
  } catch (err) {
    console.error('[quotationController.submitSoToCorporate] Error:', err);
    return res.status(500).json({ error: 'Internal server error submitting to Corporate' });
  }
};

// 5. Corporate approves Deal -> Converted to Production Order & disappears from Deals table
exports.corporateApproveSo = async (req, res) => {
  try {
    const { id } = req.params;
    const { approval_notes } = req.body;

    const { data: quotation, error: fetchErr } = await supabase
      .from('quotations')
      .select('id, quotation_no, title, status, final_quote_value, metrics_summary, organization_id, branch_id, lead_id, created_at')
      .eq('id', id)
      .single();

    if (fetchErr || !quotation) {
      return res.status(404).json({ error: 'Quotation not found' });
    }

    // Only designated HQ staff may give HQ approval, and only to a deal that is waiting for it
    if (!canHqApprove(req.user)) {
      return res.status(403).json({ error: 'Access Denied: HQ approval is restricted to HQ approvers.' });
    }
    if ((quotation.metrics_summary?.so_deal_stage || 'NEW_DEALS') !== 'PENDING_CORP_APPROVAL') {
      return res.status(400).json({ error: 'This deal is not waiting for HQ approval (it must be sent to HQ after BM approval).' });
    }

    const existingMetrics = quotation.metrics_summary || {};
    const authorName = req.user?.fullName || req.user?.full_name || req.user?.email || 'Corporate Approver';
    const now = new Date().toISOString();

    const updatedMeta = {
      ...(existingMetrics.so_deal_meta || {}),
      corp_approved_at: now,
      corp_approved_by: req.user?.id || null,
      corp_approved_by_name: authorName,
      corp_approval_notes: approval_notes || null
    };

    const updatedMetrics = {
      ...existingMetrics,
      so_deal_stage: 'CORP_APPROVED',
      so_deal_meta: updatedMeta
    };

    const { data: updatedQuote, error: updateErr } = await supabase
      .from('quotations')
      .update({ metrics_summary: updatedMetrics, updated_at: now })
      .eq('id', id)
      .select('id, quotation_no, status, metrics_summary')
      .single();

    if (updateErr) {
      return res.status(500).json({ error: 'Failed to record Corporate approval on quotation' });
    }

    // Ensure order exists in orders table with status 'Corporate Accepted', and record SO expenses
    try {
      const { recordFinalSalesOrderExpenses } = require('../utils/soExpenses');
      const { data: existingOrder } = await supabase
        .from('orders')
        .select('id, order_no, branch_id, quotation_id, created_at')
        .eq('quotation_id', quotation.id)
        .maybeSingle();

      let finalOrder = null;
      if (existingOrder) {
        const { data: updOrd } = await supabase
          .from('orders')
          .update({
            status: 'Corporate Accepted',
            corporate_action: 'Accepted',
            corporate_action_at: now,
            corporate_action_by: req.user?.id || null,
            corporate_action_reason: approval_notes || null,
            updated_at: now
          })
          .eq('id', existingOrder.id)
          .select()
          .single();
        finalOrder = updOrd || { ...existingOrder, status: 'Corporate Accepted' };
      } else {
        const branch_id = quotation.branch_id || req.user?.branchId || 1;
        const order_no = await generateNextDocumentNumber(supabase, {
          prefix: 'SO',
          table: 'orders',
          column: 'order_no',
          branch: branch_id || 1,
          date: new Date()
        });

        const { data: insOrd, error: insOrdErr } = await supabase
          .from('orders')
          .insert([{
            quotation_id: quotation.id,
            branch_id: branch_id,
            order_no: order_no,
            status: 'Corporate Accepted',
            corporate_action: 'Accepted',
            corporate_reason: approval_notes || null,
            corporate_action_at: now,
            corporate_action_by: req.user?.id || null,
            created_at: now,
            updated_at: now
          }])
          .select()
          .single();

        if (insOrdErr) {
          // Fallback without optional corporate columns if schema cache is older
          const { data: baseOrd, error: baseOrdErr } = await supabase
            .from('orders')
            .insert([{
              quotation_id: quotation.id,
              branch_id: branch_id,
              order_no: order_no,
              status: 'Corporate Accepted',
              created_at: now,
              updated_at: now
            }])
            .select()
            .single();
          if (baseOrdErr) throw baseOrdErr;
          finalOrder = baseOrd;
        } else {
          finalOrder = insOrd;
        }
      }

      if (finalOrder) {
        await recordFinalSalesOrderExpenses({
          supabase,
          order: finalOrder,
          quotation,
          performedBy: req.user?.id || null
        });
        try {
          const stockTierController = require('./stockTierController');
          await stockTierController.reserveOrderStockInternal(
            finalOrder.id,
            finalOrder.branch_id || quotation.branch_id || 1,
            req.user?.fullName || req.user?.id || 'Corporate'
          );
        } catch (resErr) {
          console.warn('[corporateApproveSo] Warning reserving stock for SO:', resErr.message);
        }
      }
    } catch (orderErr) {
      console.error('[corporateApproveSo] Failed creating order record:', orderErr.message);
      return res.status(500).json({ error: `Failed to create Sales Order: ${orderErr.message}` });
    }

    // Update associated lead to 'SO Converted Deals'
    if (quotation.organization_id || quotation.lead_id) {
      try {
        let leadQuery = supabase.from('leads').update({ status: 'SO Converted Deals', updated_at: now });
        if (quotation.lead_id) {
          await leadQuery.eq('id', quotation.lead_id);
        } else {
          await leadQuery.eq('organization_id', quotation.organization_id);
        }
      } catch (lErr) {
        console.warn('[corporateApproveSo] Warning updating lead status:', lErr.message);
      }
    }

    await notifyQuoteEvent(req, id, 'deal_hq_approved');
    return res.json({
      success: true,
      message: 'Deal approved by Corporate and converted to active Production Sales Order.',
      data: updatedQuote
    });
  } catch (err) {
    console.error('[quotationController.corporateApproveSo] Error:', err);
    return res.status(500).json({ error: 'Internal server error during Corporate approval' });
  }
};

// 5b. Corporate Review Action (Hold / Reject) on PENDING_CORP_APPROVAL deal
exports.corporateReviewSo = async (req, res) => {
  try {
    const { id } = req.params;
    const { action, reason } = req.body || {};
    if (!['Hold', 'Reject'].includes(action)) {
      return res.status(400).json({ error: 'Action must be Hold or Reject.' });
    }
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: `A reason is required to ${action.toLowerCase()} this deal.` });
    }

    const { data: quotation, error: fetchErr } = await supabase
      .from('quotations')
      .select('*')
      .eq('id', id)
      .single();
    if (fetchErr || !quotation) {
      return res.status(404).json({ error: 'Quotation not found' });
    }

    const currentStage = quotation.metrics_summary?.so_deal_stage || 'NEW_DEALS';
    if (currentStage !== 'PENDING_CORP_APPROVAL') {
      return res.status(400).json({ error: 'This deal is not waiting for HQ approval.' });
    }

    const now = new Date().toISOString();
    const existingMetrics = quotation.metrics_summary || {};
    const nextStage = action === 'Hold' ? 'PENDING_CORP_APPROVAL' : 'SO_DRAFT';
    const updatedMeta = {
      ...(existingMetrics.so_deal_meta || {}),
      corp_hold: action === 'Hold',
      corp_hold_reason: action === 'Hold' ? String(reason).trim() : null,
      corp_rejected: action === 'Reject',
      corp_rejection_reason: action === 'Reject' ? String(reason).trim() : null,
      corp_reviewed_at: now,
      corp_reviewed_by: req.user?.id || null,
      corp_reviewed_by_name: req.user?.fullName || req.user?.email || 'Corporate HQ'
    };

    const { data: updatedQuote, error: updateErr } = await supabase
      .from('quotations')
      .update({
        metrics_summary: {
          ...existingMetrics,
          so_deal_stage: nextStage,
          so_deal_meta: updatedMeta
        },
        updated_at: now
      })
      .eq('id', id)
      .select()
      .single();

    if (updateErr) {
      return res.status(500).json({ error: 'Failed to record Corporate review action' });
    }

    return res.json({
      success: true,
      message: action === 'Hold'
        ? 'Deal placed on Hold by Corporate HQ.'
        : 'Deal rejected by Corporate HQ and returned to SO Draft.',
      data: updatedQuote
    });
  } catch (err) {
    console.error('[quotationController.corporateReviewSo] Error:', err);
    return res.status(500).json({ error: 'Internal server error during Corporate review' });
  }
};



// POST /quotations/:id/send-email  { to, subject, message }
// Emails the proposal link to the customer through Brevo and records the send on the quote.
exports.sendProposalEmail = async (req, res) => {
  try {
    const { id } = req.params;
    const { to, subject, message, draft } = req.body || {};
    const isDraft = Boolean(draft);

    const { data: quote, error } = await supabase
      .from("quotations")
      .select("id, quotation_no, title, status, organization_id, metrics_summary, organizations(name, contact_email)")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    if (!quote) return res.status(404).json({ error: "Quotation not found." });
    if (!(await canSeeQuote(req, quote))) return res.status(403).json({ error: "Access Denied: this quotation is not yours." });
    // Draft copy (watermarked, status unchanged) only before BM approval; the final proposal only after it
    if (isDraft && !PRE_APPROVAL_STATUSES.includes(quote.status)) {
      return res.status(400).json({ error: "This quotation is already approved; use Send to Customer instead." });
    }
    if (!isDraft && !FINAL_SEND_STATUSES.includes(quote.status)) {
      return res.status(400).json({ error: `Only BM-approved quotations can be sent to the customer (status: ${quote.status || "Draft"}). Use Send Draft for an unapproved copy.` });
    }

    const recipient = String(to || quote.organizations?.contact_email || "").trim();
    const ms = quote.metrics_summary || {};
    const shareToken = ms.share_token || crypto.randomBytes(18).toString("base64url");
    const shareUrl = `${apiBaseUrl(req)}/api/quotations/${quote.id}/share?t=${shareToken}`;

    // The proposal link always goes in, with the token; drop any untokenised link the editor pre-filled
    const cleaned = String(message || "").replace(/https?:\/\/\S*\/api\/quotations\/\d+\/share\S*/g, shareUrl);
    const draftNote = isDraft ? "\n\nPlease note: this is a DRAFT for your review. It has not been approved yet and is subject to change." : "";
    const text = (cleaned.includes(shareUrl)
      ? cleaned
      : `${cleaned.trim()}\n\nView and download your ${isDraft ? "draft " : ""}proposal:\n${shareUrl}`) + draftNote;
    const defaultSubject = isDraft
      ? `DRAFT (not approved) - Quotation #${quote.quotation_no}`
      : `Quotation Proposal #${quote.quotation_no}`;

    const sent = await sendMail({
      to: recipient,
      subject: subject || defaultSubject,
      text,
      replyTo: req.user?.email,
    });
    if (!sent.ok) {
      const code = sent.code === "MAIL_NOT_CONFIGURED" ? 503 : 400;
      return res.status(code).json({ error: sent.error, code: sent.code });
    }

    const sentAt = new Date().toISOString();
    const emails = Array.isArray(ms.emails) ? ms.emails : [];
    const sentBy = req.user?.fullName || req.user?.full_name || req.user?.email || null;
    emails.push({
      type: isDraft ? "draft" : "proposal",
      to: sent.to,
      subject: subject || defaultSubject,
      message_id: sent.messageId,
      sent_at: sentAt,
      sent_by: req.user?.id || null,
      sent_by_name: sentBy,
    });
    // Final send: BM Approved -> Pending Customer Approval (re-sends keep the current status)
    const nextStatus = !isDraft && quote.status === "BM Approved" ? "Pending Customer Approval" : quote.status;
    const draftShares = Array.isArray(ms.draft_shares) ? ms.draft_shares : [];
    await supabase
      .from("quotations")
      .update({
        status: nextStatus,
        metrics_summary: {
          ...ms, share_token: shareToken, emails, last_emailed_at: sentAt,
          ...(isDraft
            ? { draft_shares: [...draftShares, { channel: "email", to: sent.to, sent_at: sentAt, sent_by_name: sentBy }] }
            : { sent_to_customer: true, sent_to_customer_at: ms.sent_to_customer_at || sentAt, sent_to_customer_by_name: ms.sent_to_customer_by_name || sentBy }),
        },
        updated_at: sentAt,
      })
      .eq("id", quote.id);

    try {
      await supabase.from("record_activity_logs").insert([{
        entity_type: "Quotation",
        entity_id: quote.id,
        action: isDraft ? "DRAFT_EMAILED" : "PROPOSAL_EMAILED",
        performed_by: toSafeInt(req.user?.id),
        details: { quotation_no: quote.quotation_no, to: sent.to, message_id: sent.messageId, sent_by_name: req.user?.fullName || null },
      }]);
    } catch (logErr) {
      console.warn("[sendProposalEmail] activity log failed:", logErr.message);
    }

    res.json({
      success: true,
      message: `${isDraft ? "Draft (not approved)" : "Proposal"} emailed to ${sent.to.join(", ")}`,
      status: nextStatus, to: sent.to, message_id: sent.messageId, share_url: shareUrl,
    });
  } catch (err) {
    console.error("[sendProposalEmail]", err.message);
    res.status(500).json({ error: err.message });
  }
};

// POST /quotations/:id/share-link -> { share_url } (tokenised customer link, e.g. for WhatsApp)
exports.getShareLink = async (req, res) => {
  try {
    const { data: quote, error } = await supabase
      .from("quotations")
      .select("id, status, metrics_summary")
      .eq("id", req.params.id)
      .maybeSingle();
    if (error) throw error;
    if (!quote) return res.status(404).json({ error: "Quotation not found." });
    if (!SHAREABLE_STATUSES.includes(quote.status)) {
      return res.status(400).json({ error: `The proposal link is available once the Branch Manager has approved the quote (current status: ${quote.status || "Draft"}).` });
    }
    const ms = quote.metrics_summary || {};
    let token = ms.share_token;
    if (!token) {
      token = crypto.randomBytes(18).toString("base64url");
      await supabase.from("quotations").update({ metrics_summary: { ...ms, share_token: token } }).eq("id", quote.id);
    }
    res.json({ share_url: `${apiBaseUrl(req)}/api/quotations/${quote.id}/share?t=${token}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/quotations/previous-sales-orders?orgId=<id>
exports.getPreviousSalesOrders = async (req, res) => {
  const { orgId } = req.query;
  if (!orgId) {
    return res.status(400).json({ error: "orgId is required" });
  }

  try {
    const { data: ordersData, error: ordErr } = await supabase
      .from("orders")
      .select(
        "id, order_no, quotation_id, status, created_at, quotations!inner(id, quotation_no, title, status, final_quote_value, organization_id, metrics_summary, created_at, quotation_items(id))"
      )
      .eq("quotations.organization_id", orgId)
      .neq("status", "Cancelled")
      .order("created_at", { ascending: false });

    if (ordErr) throw ordErr;

    const results = (ordersData || []).map((ord) => {
      const q = Array.isArray(ord.quotations) ? ord.quotations[0] : ord.quotations;
      return {
        order_id: ord.id,
        order_no: ord.order_no,
        quotation_id: ord.quotation_id || q?.id || null,
        quotation_no: q?.quotation_no || null,
        title: q?.title || ord.order_no || `Order #${ord.id}`,
        status: ord.status || q?.status || "Confirmed",
        final_quote_value: q?.final_quote_value || 0,
        items_count: Array.isArray(q?.quotation_items) ? q.quotation_items.length : 0,
        created_at: ord.created_at || q?.created_at,
      };
    });

    // Also include Approved quotations for this org if they don't already have an order row
    const linkedQuoteIds = new Set(results.map((r) => String(r.quotation_id)).filter(Boolean));
    const { data: approvedQuotes, error: aqErr } = await supabase
      .from("quotations")
      .select("id, quotation_no, title, status, final_quote_value, created_at, quotation_items(id)")
      .eq("organization_id", orgId)
      .eq("status", "Approved")
      .order("created_at", { ascending: false });

    if (aqErr) throw aqErr;

    (approvedQuotes || []).forEach((q) => {
      if (!linkedQuoteIds.has(String(q.id))) {
        results.push({
          order_id: null,
          order_no: q.quotation_no || `QT-${q.id}`,
          quotation_id: q.id,
          quotation_no: q.quotation_no,
          title: q.title || q.quotation_no || `Quote #${q.id}`,
          status: q.status,
          final_quote_value: q.final_quote_value || 0,
          items_count: Array.isArray(q.quotation_items) ? q.quotation_items.length : 0,
          created_at: q.created_at,
        });
      }
    });

    res.json(results);
  } catch (err) {
    console.error("[getPreviousSalesOrders]", err.message);
    res.status(500).json({ error: err.message });
  }
};

// GET /api/quotations/previous-sales-orders/:orderId/members?quotationId=<id>
exports.getPreviousSalesOrderMembers = async (req, res) => {
  const { orderId } = req.params;
  const { quotationId } = req.query;

  try {
    let order = null;
    let quotation = null;

    if (orderId && orderId !== "quote") {
      const { data: ord } = await supabase
        .from("orders")
        .select("*")
        .eq("id", orderId)
        .maybeSingle();
      order = ord || null;
    }

    const targetQuoteId = quotationId || order?.quotation_id;
    if (targetQuoteId) {
      const { data: q } = await supabase
        .from("quotations")
        .select("*")
        .eq("id", targetQuoteId)
        .maybeSingle();
      quotation = q || null;
    }

    const orgId = order?.organization_id || quotation?.organization_id;
    if (!orgId) {
      return res.status(404).json({ error: "Sales order or organization not found" });
    }

    const [{ data: departments }, { data: members }] = await Promise.all([
      supabase.from("departments").select("*").eq("organization_id", orgId),
      supabase.from("registry_members").select("*").eq("organization_id", orgId),
    ]);

    const deptMap = {};
    (departments || []).forEach((d) => {
      deptMap[String(d.id)] = d;
    });

    const memberIds = (members || []).map((m) => m.id);
    const latestMeasByMember = {};

    if (memberIds.length > 0) {
      const { data: measurements } = await supabase
        .from("measurements")
        .select("id, member_id, suggested_size, dynamic_data, status, recorded_at")
        .in("member_id", memberIds)
        .order("recorded_at", { ascending: false });

      (measurements || []).forEach((m) => {
        const key = String(m.member_id);
        if (!latestMeasByMember[key]) {
          latestMeasByMember[key] = m;
        }
      });
    }

    const prevSelectedIds = new Set(
      Array.isArray(quotation?.metrics_summary?.selected_members)
        ? quotation.metrics_summary.selected_members.map((sm) => String(sm.id))
        : []
    );

    const enrichedMembers = (members || []).map((m) => {
      const dept = m.department_id ? deptMap[String(m.department_id)] : null;
      const latestMeas = latestMeasByMember[String(m.id)] || null;
      const resolvedDesignation =
        m.designation || dept?.division || dept?.section || null;
      return {
        id: m.id,
        full_name: m.full_name,
        admission_no: m.admission_no || null,
        gender: m.gender || null,
        department_id: m.department_id || null,
        department_name: dept?.name || "General",
        designation: resolvedDesignation,
        suggested_size: latestMeas?.suggested_size || null,
        dynamic_data: latestMeas?.dynamic_data || null,
        measurement_status: latestMeas?.status || null,
        recorded_at: latestMeas?.recorded_at || null,
        in_previous_order_subset: prevSelectedIds.size > 0 ? prevSelectedIds.has(String(m.id)) : true,
      };
    });

    res.json({
      order,
      quotation,
      departments: departments || [],
      members: enrichedMembers,
    });
  } catch (err) {
    console.error("[getPreviousSalesOrderMembers]", err.message);
    res.status(500).json({ error: err.message });
  }
};
