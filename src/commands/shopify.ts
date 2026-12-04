import { Command } from 'commander';
import { publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { bold, cyan, dim, green, printResult, printTable, red, yellow } from '../output.js';

/**
 * Shopify: `/v1/shopify` (backend routes/publicShopify.ts). The merchant's
 * connected store: read the imported catalog, PROPOSE a plan (better listing
 * copy, product images, or a whole campaign with a discount and social posts),
 * then follow it.
 *
 * THE APPROVAL RULE. Proposing changes nothing in the store. A plan reaches the
 * live store only once it is approved, and only the merchant may approve:
 * in Genfire (the plan's `approve_url`), or with an API key they created
 * (GENFIRE_API_KEY). A `genfire auth login` session holds an OAuth token, so
 * `approve` and `release` get 403 `shopify_approval_required`. This CLI then
 * prints the link and stops. It never opens a browser for an approval.
 *
 * Images are what cost credits: quoted on the plan, charged after approval.
 *
 * `{ hidden: true }`, like `drama`: the backend flag `shopifyV1` opens to
 * admins first, so every other account gets 503 `shopify_unavailable`. Drop
 * `hidden` when the flag is on for everyone. Every call goes through
 * `publicApiRequest` (the pinned SDK has no Shopify methods).
 */

interface ShopifyStoreView {
  object: 'shopify_store';
  shop_id: string;
  shop_domain: string;
  status: string;
  needs_reconnect: boolean;
  last_sync_at: string | null;
}

interface ShopifyProductRow {
  object: 'shopify_product';
  product_id: string;
  title: string;
  status: string;
  product_type: string | null;
  total_inventory: number | null;
  price: string | null;
  image_url: string | null;
}

interface ShopifyProductDetail extends ShopifyProductRow {
  description_html: string | null;
  vendor: string | null;
  tags: string[];
  seo_title: string | null;
  seo_description: string | null;
  images: Array<{ url: string; alt: string | null }>;
  variants: Array<{ title: string; sku: string | null; price: string | null; available: boolean; inventory: number | null }>;
  updated_at: string | null;
}

interface ProposalCampaign {
  name: string;
  starts_at: string;
  ends_at: string | null;
  discount: { percentage: number; code: string; applies_to: string } | null;
  posts: { accounts: string[]; caption: string; scheduled_at: string } | null;
}

/** What `plan` and `campaign` return (201): a draft plan and where to approve it. */
interface ShopifyProposal {
  object: 'shopify_plan';
  plan_id: string;
  status: string;
  hold_for_review: boolean;
  products: Array<{ product_id: string; title: string; changed_fields: string[]; images: number; rationale: string }>;
  images: number;
  estimated_credits: number;
  credit_ceiling: number;
  campaign?: ProposalCampaign;
  skipped_unknown_ids?: string[];
  notes?: string[];
  approve_url: string;
}

/** Where a plan stands (`status`, `plans`, and the answers of approve, release, run, discard). */
interface ShopifyPlanView {
  object: 'shopify_plan';
  plan_id: string;
  status: string;
  hold_for_review: boolean;
  released: boolean;
  steps_total: number;
  steps_done: number;
  published: number;
  held_for_review: number;
  conflicts: number;
  failed: number;
  credits_spent: number;
  credit_ceiling: number;
  error?: string;
  results: Array<{ product_id: string; outcome: string; published_fields: string[]; images?: string[]; images_attached: number; error?: string }>;
  campaign?: {
    name: string;
    campaign_id: string | null;
    discount_code: string | null;
    discount_created: boolean;
    outcome: {
      status: string;
      posts: Array<{ account: string; post_id: string; scheduled_at: string }>;
      skipped: Array<{ account: string; reason: string }>;
      error?: string;
    } | null;
  };
  approve_url: string | null;
  created_at: string;
  /** approve, release and run: whether a run was queued. */
  queued?: boolean;
}

interface ShopifyCampaignView {
  object: 'shopify_campaign';
  campaign_id: string;
  name: string;
  status: string;
  starts_at: string;
  ends_at: string | null;
  products: number;
  discount: { code: string; percentage: number } | null;
  posted_to: string[];
  plan_id: string | null;
}

const storePath = (shopId: string, suffix = '') => `/shopify/stores/${encodeURIComponent(shopId)}${suffix}`;
const planPath = (planId: string, suffix = '') => `/shopify/plans/${encodeURIComponent(planId)}${suffix}`;
const write = (line = '') => process.stdout.write(`${line}\n`);
const when = (iso: string | null | undefined) => (iso ? iso.replace('T', ' ').slice(0, 16) : '');

/** "a, b,,c" → ['a', 'b', 'c'] (undefined when empty). */
function list(raw: string | undefined): string[] | undefined {
  const items = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

function wholeNumber(raw: string | undefined, flag: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliError(`${flag} must be a whole number from ${min} to ${max}.`, 'invalid_argument');
  }
  return n;
}

function renderProposal(p: ShopifyProposal): void {
  write(`${green('✓')} Proposed plan ${bold(p.plan_id)} ${dim(`(${p.status})`)}. Nothing changes in the store until it is approved.`);
  if (p.products.length) {
    write();
    printTable(
      p.products.map((row) => ({
        product_id: row.product_id,
        title: row.title.slice(0, 40),
        changes: row.changed_fields.length ? row.changed_fields.join(', ') : 'none',
        images: row.images
      })),
      ['product_id', 'title', 'changes', 'images']
    );
  }
  const c = p.campaign;
  if (c) {
    write();
    write(`${dim('Campaign:')}  ${bold(c.name)} ${dim(`${when(c.starts_at)} → ${c.ends_at ? when(c.ends_at) : 'open-ended'}`)}`);
    if (c.discount) write(`${dim('Discount:')}  ${c.discount.percentage}% off ${c.discount.applies_to}, code ${bold(c.discount.code)}`);
    if (c.posts) {
      write(`${dim('Posts to:')}  ${c.posts.accounts.join(', ')} ${dim(`at ${when(c.posts.scheduled_at)}`)}`);
      write(`${dim('Caption:')}   ${c.posts.caption.replace(/\s+/g, ' ').slice(0, 120)}`);
    }
  }
  write();
  write(`${dim('Images:')}    ${p.images}`);
  write(`${dim('Credits:')}   about ${p.estimated_credits}, at most ${p.credit_ceiling} ${dim('(charged only after approval)')}`);
  if (p.hold_for_review) {
    write(yellow('First plan for this store: everything is generated, but nothing is published until the plan is released.'));
  }
  if (p.skipped_unknown_ids?.length) write(yellow(`Skipped (not in the imported catalog): ${p.skipped_unknown_ids.join(', ')}`));
  for (const note of p.notes ?? []) write(dim(`Note: ${note}`));
  write();
  write(bold('Approve it in Genfire:'));
  write(`  ${cyan(p.approve_url)}`);
  write();
  write(dim(`Follow it: genfire shopify status ${p.plan_id}   Discard it: genfire shopify discard ${p.plan_id}`));
}

function renderPlan(p: ShopifyPlanView): void {
  const held = p.hold_for_review ? dim(p.released ? ' (held, released)' : ' (held for review)') : '';
  write(`${bold(p.plan_id)}  ${p.status === 'failed' ? red(p.status) : p.status}${held}`);
  write(`${dim('Steps:')}     ${p.steps_done}/${p.steps_total} done · ${p.published} published · ${p.held_for_review} held · ${p.conflicts} conflicts · ${p.failed} failed`);
  write(`${dim('Credits:')}   ${p.credits_spent} spent, at most ${p.credit_ceiling}`);
  if (p.error) write(`${red('Error:')}     ${p.error}`);
  if (p.results?.length) {
    write();
    printTable(
      p.results.map((r) => ({
        product_id: r.product_id,
        outcome: r.outcome,
        fields: r.published_fields.join(', '),
        images: r.images_attached || r.images?.length || 0,
        error: (r.error ?? '').replace(/\s+/g, ' ').slice(0, 60)
      })),
      ['product_id', 'outcome', 'fields', 'images', 'error']
    );
  }
  const c = p.campaign;
  if (c) {
    write();
    write(`${dim('Campaign:')}  ${bold(c.name)}${c.campaign_id ? dim(` (${c.campaign_id})`) : ''}`);
    if (c.discount_code) write(`${dim('Discount:')}  ${c.discount_code} ${dim(c.discount_created ? '(created in the store)' : '(not created yet)')}`);
    if (c.outcome) {
      write(`${dim('Posting:')}   ${c.outcome.status}`);
      for (const post of c.outcome.posts) write(`  ${green('✓')} ${post.account} ${dim(`${post.post_id} at ${when(post.scheduled_at)}`)}`);
      for (const skip of c.outcome.skipped) write(`  ${yellow('-')} ${skip.account} ${dim(skip.reason)}`);
      if (c.outcome.error) write(`  ${red(c.outcome.error)}`);
    }
  }
  if (p.status === 'draft' && p.approve_url) {
    write();
    write(bold('Waiting for approval. Approve it in Genfire:'));
    write(`  ${cyan(p.approve_url)}`);
  } else if (p.status === 'approved') {
    write();
    write(dim(`Approved, not started yet. Start it: genfire shopify run ${p.plan_id}`));
  } else if (p.status === 'completed' && p.hold_for_review && !p.released) {
    write();
    write(dim(`Held for review. Release it in Genfire, or: genfire shopify release ${p.plan_id}`));
  }
}

/**
 * approve / release. An OAuth session (a `genfire auth login` token) is refused
 * with 403 `shopify_approval_required` and the page where the merchant does it:
 * print that link, never open it, and fail, because nothing was approved.
 */
async function merchantAction(verb: 'approve' | 'release', planId: string): Promise<ShopifyPlanView> {
  try {
    return await publicApiRequest<ShopifyPlanView>('POST', planPath(planId, `/${verb}`), { body: {} });
  } catch (err) {
    if (!(err instanceof CliError) || err.code !== 'shopify_approval_required') throw err;
    const raw = err.payload?.approve_url;
    const approveUrl = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    printResult(
      { object: 'shopify_approval_required', plan_id: planId, action: verb, approve_url: approveUrl, detail: err.message },
      () => {
        write(`${yellow('!')} ${bold(`Plan ${planId} needs the merchant to ${verb} it.`)}`);
        write(`  A signed-in CLI cannot ${verb} store changes. The merchant does that in Genfire, or with an API key they created (GENFIRE_API_KEY).`);
        write();
        if (approveUrl) {
          write(bold(`Open this link to review and ${verb} it:`));
          write(`  ${cyan(approveUrl)}`);
          write();
        }
        write(dim(`Then follow it: genfire shopify status ${planId}`));
      }
    );
    throw new CliError(
      `Plan ${planId} was not ${verb}d. The merchant must ${verb} it in Genfire${approveUrl ? `: ${approveUrl}` : '.'}`,
      'shopify_approval_required',
      1,
      undefined,
      err.payload
    );
  }
}

export function registerShopifyCommand(program: Command): void {
  const shopify = program
    .command('shopify', { hidden: true })
    .description('Shopify: propose listing, image and campaign plans for your connected store (the merchant approves them)');

  shopify
    .command('stores')
    .description('Your connected Shopify stores')
    .action(async () => {
      const response = await publicApiRequest<{ object: 'list'; data: ShopifyStoreView[] }>('GET', '/shopify/stores');
      printResult(response, () => {
        if (!response.data?.length) {
          write(dim('No Shopify store is connected. Connect one in Genfire under Connectors.'));
          return;
        }
        printTable(
          response.data.map((s) => ({
            shop_id: s.shop_id,
            domain: s.shop_domain,
            status: s.needs_reconnect ? `${s.status} (reconnect)` : s.status,
            last_sync: when(s.last_sync_at)
          })),
          ['shop_id', 'domain', 'status', 'last_sync']
        );
      });
    });

  shopify
    .command('products <shopId>')
    .description("Search the store's imported catalog by title")
    .option('-q, --query <text>', 'Match product titles containing this')
    .option('--limit <n>', 'How many (1-50)')
    .option('--in-stock', 'Only products that can be sold now')
    .action(async (shopId: string, opts: { query?: string; limit?: string; inStock?: boolean }) => {
      const limit = wholeNumber(opts.limit, '--limit', 1, 50);
      const params: string[] = [];
      if (opts.query?.trim()) params.push(`query=${encodeURIComponent(opts.query.trim())}`);
      if (limit !== undefined) params.push(`limit=${limit}`);
      if (opts.inStock) params.push('in_stock_only=true');
      const response = await publicApiRequest<{ object: 'list'; data: ShopifyProductRow[]; has_more: boolean }>(
        'GET', `${storePath(shopId, '/products')}${params.length ? `?${params.join('&')}` : ''}`
      );
      printResult(response, () => {
        if (!response.data?.length) {
          write(dim('No matching products.'));
          return;
        }
        printTable(
          response.data.map((p) => ({
            product_id: p.product_id,
            title: p.title.slice(0, 48),
            status: p.status,
            price: p.price ?? '',
            inventory: p.total_inventory ?? ''
          })),
          ['product_id', 'title', 'status', 'price', 'inventory']
        );
        if (response.has_more) write(dim('More match. Narrow with --query or raise --limit.'));
      });
    });

  shopify
    .command('product <shopId> <productId>')
    .description('One imported product: copy, SEO, images and variants')
    .action(async (shopId: string, productId: string) => {
      const p = await publicApiRequest<ShopifyProductDetail>('GET', storePath(shopId, `/products/${encodeURIComponent(productId)}`));
      printResult(p, () => {
        write(`${bold(p.title)} ${dim(`(${p.product_id}, ${p.status})`)}`);
        if (p.product_type) write(`${dim('Type:')}      ${p.product_type}`);
        if (p.vendor) write(`${dim('Vendor:')}    ${p.vendor}`);
        if (p.price) write(`${dim('Price:')}     ${p.price}`);
        if (p.total_inventory !== null && p.total_inventory !== undefined) write(`${dim('Inventory:')} ${p.total_inventory}`);
        if (p.tags?.length) write(`${dim('Tags:')}      ${p.tags.join(', ')}`);
        if (p.seo_title) write(`${dim('SEO title:')} ${p.seo_title}`);
        if (p.seo_description) write(`${dim('SEO text:')}  ${p.seo_description}`);
        const text = (p.description_html ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (text) write(`${dim('About:')}     ${text.slice(0, 240)}${text.length > 240 ? '…' : ''}`);
        write(`${dim('Images:')}    ${p.images?.length ?? 0}`);
        if (p.variants?.length) {
          write();
          printTable(
            p.variants.map((v) => ({ variant: v.title, sku: v.sku ?? '', price: v.price ?? '', available: v.available ? 'yes' : 'no', inventory: v.inventory ?? '' })),
            ['variant', 'sku', 'price', 'available', 'inventory']
          );
        }
      });
    });

  shopify
    .command('plan <shopId>')
    .description('Propose better listings (copy and/or new images) for 1-20 products. Changes nothing until approved')
    .requiredOption('--products <ids>', 'Comma-separated product ids (see `genfire shopify products`)')
    .option('--images <n>', 'New images per product (0-4); images are what cost credits')
    .option('--instruction <text>', 'Direction for the copy and images, e.g. "warmer tone, mention free shipping"')
    .option('--no-copy', 'Leave the listing text as it is (images only)')
    .action(async (shopId: string, opts: { products: string; images?: string; instruction?: string; copy: boolean }) => {
      const productIds = list(opts.products);
      if (!productIds) throw new CliError('--products needs at least one product id.', 'invalid_argument');
      const images = wholeNumber(opts.images, '--images', 0, 4);
      const proposal = await publicApiRequest<ShopifyProposal>('POST', storePath(shopId, '/plans'), {
        body: {
          product_ids: productIds,
          ...(images !== undefined ? { images_per_product: images } : {}),
          ...(opts.instruction?.trim() ? { instruction: opts.instruction.trim() } : {}),
          ...(opts.copy === false ? { improve_copy: false } : {})
        }
      });
      printResult(proposal, () => renderProposal(proposal));
    });

  shopify
    .command('campaign <shopId>')
    .description('Propose a whole promotion as one plan: listings, images, a discount code and social posts. Changes nothing until approved')
    .requiredOption('--name <name>', 'Campaign name, e.g. "Spring sale"')
    .option('--products <ids>', 'Comma-separated product ids to promote')
    .option('--discount <percent>', 'Percent off, a whole number 1-100')
    .option('--store-wide', 'The discount applies to every product')
    .option('--once-per-customer', 'Each customer may use the code once')
    .option('--starts <iso>', 'When the promotion starts (ISO 8601)')
    .option('--ends <iso>', 'When it ends (ISO 8601)')
    .option('--images <n>', 'New images per promoted product (0-4)')
    .option('--instruction <text>', 'Direction for the copy and images')
    .option('--no-copy', 'Leave the listing text as it is')
    .option('--post-to <accounts>', 'Comma-separated social accounts: a platform (instagram) or platform:accountId (facebook:123)')
    .option('--caption <text>', 'Post caption (the discount code is added to it)')
    .option('--post-at <iso>', 'When to post (default: when the promotion starts)')
    .option('--extra-images <urls>', 'Comma-separated Genfire-hosted image URLs to post besides the generated ones')
    .action(async (shopId: string, opts: {
      name: string; products?: string; discount?: string; storeWide?: boolean; oncePerCustomer?: boolean;
      starts?: string; ends?: string; images?: string; instruction?: string; copy: boolean;
      postTo?: string; caption?: string; postAt?: string; extraImages?: string;
    }) => {
      if (!opts.name.trim()) throw new CliError('--name cannot be empty.', 'invalid_argument');
      const discount = wholeNumber(opts.discount, '--discount', 1, 100);
      const images = wholeNumber(opts.images, '--images', 0, 4);
      const productIds = list(opts.products);
      const postTo = list(opts.postTo);
      const extraImages = list(opts.extraImages);
      const proposal = await publicApiRequest<ShopifyProposal>('POST', storePath(shopId, '/campaigns'), {
        body: {
          name: opts.name.trim(),
          ...(productIds ? { product_ids: productIds } : {}),
          ...(discount !== undefined ? { discount_percent: discount } : {}),
          ...(opts.storeWide ? { store_wide: true } : {}),
          ...(opts.oncePerCustomer ? { applies_once_per_customer: true } : {}),
          ...(opts.starts?.trim() ? { starts_at: opts.starts.trim() } : {}),
          ...(opts.ends?.trim() ? { ends_at: opts.ends.trim() } : {}),
          ...(images !== undefined ? { images_per_product: images } : {}),
          ...(opts.instruction?.trim() ? { instruction: opts.instruction.trim() } : {}),
          ...(opts.copy === false ? { improve_copy: false } : {}),
          ...(postTo ? { post_to: postTo } : {}),
          ...(opts.caption?.trim() ? { caption: opts.caption.trim() } : {}),
          ...(opts.postAt?.trim() ? { scheduled_at: opts.postAt.trim() } : {}),
          ...(extraImages ? { extra_image_urls: extraImages } : {})
        }
      });
      printResult(proposal, () => renderProposal(proposal));
    });

  shopify
    .command('plans <shopId>')
    .description('Your plans for a store, newest first')
    .option('--limit <n>', 'How many (1-50)')
    .action(async (shopId: string, opts: { limit?: string }) => {
      const limit = wholeNumber(opts.limit, '--limit', 1, 50);
      const response = await publicApiRequest<{ object: 'list'; data: ShopifyPlanView[] }>(
        'GET', `${storePath(shopId, '/plans')}${limit !== undefined ? `?limit=${limit}` : ''}`
      );
      printResult(response, () => {
        if (!response.data?.length) {
          write(dim(`No plans yet. Propose one: genfire shopify plan ${shopId} --products <ids>`));
          return;
        }
        printTable(
          response.data.map((p) => ({
            plan_id: p.plan_id,
            status: p.hold_for_review && p.status === 'completed' && !p.released ? 'completed (held)' : p.status,
            campaign: p.campaign?.name ?? '',
            steps: `${p.steps_done}/${p.steps_total}`,
            published: p.published,
            failed: p.failed,
            credits: `${p.credits_spent}/${p.credit_ceiling}`,
            created: when(p.created_at)
          })),
          ['plan_id', 'status', 'campaign', 'steps', 'published', 'failed', 'credits', 'created']
        );
      });
    });

  shopify
    .command('campaigns <shopId>')
    .description("The store's campaigns: window, discount code and where they posted")
    .action(async (shopId: string) => {
      const response = await publicApiRequest<{ object: 'list'; data: ShopifyCampaignView[] }>('GET', storePath(shopId, '/campaigns'));
      printResult(response, () => {
        if (!response.data?.length) {
          write(dim(`No campaigns yet. Propose one: genfire shopify campaign ${shopId} --name "Spring sale" --discount 20`));
          return;
        }
        printTable(
          response.data.map((c) => ({
            campaign_id: c.campaign_id,
            name: c.name.slice(0, 32),
            status: c.status,
            starts: when(c.starts_at),
            ends: when(c.ends_at),
            discount: c.discount ? `${c.discount.code} (${c.discount.percentage}%)` : '',
            products: c.products,
            posted_to: c.posted_to.join(', ')
          })),
          ['campaign_id', 'name', 'status', 'starts', 'ends', 'discount', 'products', 'posted_to']
        );
      });
    });

  shopify
    .command('status <planId>')
    .description('Where a plan stands: steps, outcomes, credits and the campaign')
    .action(async (planId: string) => {
      const plan = await publicApiRequest<ShopifyPlanView>('GET', planPath(planId));
      printResult(plan, () => renderPlan(plan));
    });

  shopify
    .command('approve <planId>')
    .description('Approve a draft plan. Needs an API key the merchant created; a signed-in CLI gets the approval link instead')
    .action(async (planId: string) => {
      const plan = await merchantAction('approve', planId);
      printResult(plan, () => {
        write(`${green('✓')} Approved ${bold(plan.plan_id)}${plan.queued ? ' and started' : ''}.`);
        write(dim(`Follow it: genfire shopify status ${plan.plan_id}`));
      });
    });

  shopify
    .command('release <planId>')
    .description('Publish a finished plan that was held for review. Same rule as approve')
    .action(async (planId: string) => {
      const plan = await merchantAction('release', planId);
      printResult(plan, () => {
        write(plan.queued
          ? `${green('✓')} Releasing ${bold(plan.plan_id)}: the held results are being published.`
          : `${green('✓')} ${bold(plan.plan_id)} was already released.`);
        write(dim(`Follow it: genfire shopify status ${plan.plan_id}`));
      });
    });

  shopify
    .command('run <planId>')
    .description('Start an approved plan, or retry the steps whose images were still generating. Never runs a draft or charges twice')
    .action(async (planId: string) => {
      const plan = await publicApiRequest<ShopifyPlanView>('POST', planPath(planId, '/run'), { body: {} });
      printResult(plan, () => {
        if (plan.queued) {
          write(`${green('✓')} Started ${bold(plan.plan_id)}.`);
          write(dim(`Follow it: genfire shopify status ${plan.plan_id}`));
          return;
        }
        write(`Nothing to run: ${bold(plan.plan_id)} is ${plan.status}.`);
        if (plan.status === 'draft' && plan.approve_url) {
          write(bold('It needs approval first:'));
          write(`  ${cyan(plan.approve_url)}`);
        }
      });
    });

  shopify
    .command('discard <planId>')
    .description('Discard a draft plan (nothing was changed or charged)')
    .action(async (planId: string) => {
      const plan = await publicApiRequest<ShopifyPlanView>('POST', planPath(planId, '/cancel'), { body: {} });
      printResult(plan, () => {
        write(`${green('✓')} Discarded ${bold(plan.plan_id)}.`);
      });
    });
}
