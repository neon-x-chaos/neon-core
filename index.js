
(() => {
    'use strict';

    const VERSION = '0.7.1';
    const STORE_KEY = 'neonCore';
    const CONTRACT_VERSION = 1;
    const modules = new Map();
    const stateProviders = new Map();

    function ctx() {
        return globalThis.SillyTavern?.getContext?.() ?? null;
    }

    function clone(value) {
        if (value === undefined) return undefined;
        return JSON.parse(JSON.stringify(value));
    }

    function getRoot(create = true) {
        const context = ctx();
        if (!context) return null;
        const all = context.extensionSettings ?? (context.extensionSettings = {});
        if (!all[STORE_KEY] && create) {
            all[STORE_KEY] = {
                version: VERSION,
                contractVersion: CONTRACT_VERSION,
                modules: {},
                createdAt: Date.now(),
                updatedAt: Date.now()
            };
        }
        const root = all[STORE_KEY] ?? null;
        if (root && (!root.modules || typeof root.modules !== 'object')) root.modules = {};
        return root;
    }

    function save() {
        const context = ctx();
        const root = getRoot(false);
        if (root) root.updatedAt = Date.now();
        context?.saveSettingsDebounced?.();
    }

    // Core's own records use the K1 chat key (see "K1" below); null outside a real chat.
    function currentChatKey() {
        return chatKey();
    }

    function moduleBucket(moduleId, create = true) {
        const root = getRoot(create);
        if (!root) return null;
        if (!root.modules[moduleId] && create) {
            root.modules[moduleId] = { chats: {}, global: {}, updatedAt: Date.now() };
        }
        const bucket = root.modules[moduleId] ?? null;
        if (bucket && (!bucket.chats || typeof bucket.chats !== 'object')) bucket.chats = {};
        if (bucket && (!bucket.global || typeof bucket.global !== 'object')) bucket.global = {};
        return bucket;
    }

    // Core's own storage, in extensionSettings.neonCore.modules[moduleId].{chats, global}.
    // Each extension keeps its canonical data in its own settings bucket, never here.
    // RESERVED for Core's own future records such as the story clock (L7). (L6's list of people
    // is kept in modules.people through its own code, below.) For them: reading (has, get, getGlobal) and writing (getMutable, set, remove, setGlobal,
    // and save). Nothing uses it yet. Since K1 (0.4.9) the default chat key is the chat's
    // permanent ID, which survives renames. (Since 0.4.6 Pregnancy and Family no longer
    // bring old data across from here, and exportAll is gone. Old records stay where they are.)
    const state = {
        has(moduleId, chatKey = currentChatKey()) {
            if (!chatKey) return false;
            return Boolean(moduleBucket(moduleId, false)?.chats?.[chatKey]);
        },

        get(moduleId, fallback = null, chatKey = currentChatKey()) {
            if (!chatKey) return clone(fallback);
            const raw = moduleBucket(moduleId, false)?.chats?.[chatKey];
            return raw === undefined ? clone(fallback) : clone(raw);
        },

        getMutable(moduleId, fallback = {}, chatKey = currentChatKey()) {
            if (!chatKey) return null;
            const bucket = moduleBucket(moduleId, true);
            if (bucket.chats[chatKey] === undefined) bucket.chats[chatKey] = clone(fallback);
            return bucket.chats[chatKey];
        },

        set(moduleId, value, chatKey = currentChatKey()) {
            if (!chatKey) return false;
            const bucket = moduleBucket(moduleId, true);
            bucket.chats[chatKey] = clone(value);
            bucket.updatedAt = Date.now();
            save();
            return true;
        },

        remove(moduleId, chatKey = currentChatKey()) {
            if (!chatKey) return false;
            const bucket = moduleBucket(moduleId, false);
            if (!bucket?.chats || !(chatKey in bucket.chats)) return false;
            delete bucket.chats[chatKey];
            bucket.updatedAt = Date.now();
            save();
            return true;
        },

        getGlobal(moduleId, fallback = null) {
            const value = moduleBucket(moduleId, false)?.global;
            if (!value || Object.keys(value).length === 0) return clone(fallback);
            return clone(value);
        },

        setGlobal(moduleId, value) {
            const bucket = moduleBucket(moduleId, true);
            bucket.global = clone(value ?? {});
            bucket.updatedAt = Date.now();
            save();
            return true;
        }
    };

    // The written safety contract, plus a check of what a registered module declared.
    // (The [NEON:type:id] marker helpers and renderEphemeral were removed in 0.4.5: Neon never
    // used that marker format, and its real markers are small tags such as <NEONTEXT>.)
    const safety = {
        contract: Object.freeze({
            version: CONTRACT_VERSION,
            rules: [
                'Do not persist HTML, JavaScript, CSS, or executable UI code into SillyTavern message text.',
                'Do not destructively rewrite SillyTavern message text for Neon rendering.',
                'Render rich UI ephemerally in the DOM; saved chat must remain readable without Neon.',
                'Persist Neon simulation state in extension settings, not by injecting state blobs into chat messages.',
                'Any future inline marker must be plain text, bounded in size, and have a human-readable fallback.',
                'Disabling or uninstalling Neon must not be required to interpret or repair SillyTavern chat files.'
            ]
        }),

        auditModule(moduleId) {
            const info = modules.get(moduleId);
            return {
                moduleId,
                registered: Boolean(info),
                contractVersion: info?.contractVersion ?? null,
                storage: info?.storage ?? 'unknown',
                persistentChatMutation: info?.persistentChatMutation ?? 'unknown',
                ephemeralRendering: info?.ephemeralRendering ?? false
            };
        }
    };

    function registerModule(config = {}) {
        const moduleId = String(config.id ?? '').trim();
        if (!moduleId) throw new Error('Neon Core module registration requires an id.');

        const entry = {
            id: moduleId,
            name: String(config.name ?? moduleId),
            version: String(config.version ?? 'unknown'),
            contractVersion: Number(config.contractVersion ?? CONTRACT_VERSION),
            // Modules keep their own data (the v0.1.1 rule), so that is the default.
            storage: String(config.storage ?? 'extension-settings-owned'),
            persistentChatMutation: Boolean(config.persistentChatMutation),
            ephemeralRendering: config.ephemeralRendering !== false,
            registeredAt: Date.now()
        };

        if (entry.persistentChatMutation) {
            console.error(`[Neon Core] ${moduleId} declared persistent chat mutation. This violates the Neon safety contract.`);
        }
        modules.set(moduleId, entry);
        return clone(entry);
    }


    function registerStateProvider(moduleId, getter) {
        const id = String(moduleId ?? '').trim();
        if (!id || typeof getter !== 'function') return false;
        stateProviders.set(id, getter);
        return true;
    }

    function getModuleState(moduleId, fallback = null) {
        const getter = stateProviders.get(String(moduleId ?? '').trim());
        if (!getter) return clone(fallback);
        try {
            const value = getter();
            return value === undefined || value === null ? clone(fallback) : clone(value);
        } catch (error) {
            console.warn(`[Neon Core] State provider failed for ${moduleId}:`, error);
            return clone(fallback);
        }
    }

    // Shared launcher stack. Extensions create and style their own buttons and register
    // them here; Core only orders and positions them. Exposed as NeonCore.launcher.
    const LAUNCHER_STACK_ID = 'neon-core-launcher-stack';
    const launcherEntries = new Map();
    // How many questions wait for an answer behind each button (0.6.4), set by its extension.
    const launcherCounts = new Map();
    const countOf = id => launcherCounts.get(id) || 0;

    // The number on a button: an <em>, never a <span> (the phone menu reads a button's name from its spans).
    function drawCount(parent, n, before = null) {
        const old = parent?.querySelector?.('.neon-core-count');
        if (!n) { old?.remove(); return; }
        const el = old || document.createElement('em');
        if (!old) { el.className = 'neon-core-count'; if (before) parent.insertBefore(el, before); else parent.appendChild(el); }
        if (el.textContent !== String(n)) el.textContent = String(n);
        el.setAttribute('title', `${n} question${n === 1 ? '' : 's'} for you`);
    }

    function ensureLauncherStack() {
        let stack = document.getElementById(LAUNCHER_STACK_ID);
        if (!stack) {
            stack = document.createElement('div');
            stack.id = LAUNCHER_STACK_ID;
            stack.setAttribute('aria-label', 'Neon extensions');
            document.body.appendChild(stack);
        }
        return stack;
    }

    function sortLauncherStack() {
        const stack = ensureLauncherStack();
        const sorted = [...launcherEntries.values()].sort((a, b) => {
            const ao = Number.isFinite(a.order) ? a.order : 999;
            const bo = Number.isFinite(b.order) ? b.order : 999;
            if (ao !== bo) return ao - bo;
            return String(a.id).localeCompare(String(b.id));
        });
        // appendChild moves an existing child, so appending in sorted order reorders the stack.
        for (const entry of sorted) stack.appendChild(entry.element);
        updateMobileMenu();
    }

    // Phone-width dropdown. On narrow screens SillyTavern's chat fills the whole width and
    // covers the floating stack, so CSS hides the stack there and shows one "Neon" button just
    // above the message box instead; its menu opens upward. The menu lists every registered
    // launcher; picking one clicks that extension's own (hidden) button, so extensions need no
    // changes. It's built from SillyTavern's own classes and theme variables so it follows the
    // active theme.
    const MOBILE_ID = 'neon-core-mobile-launcher';

    function launcherLabel(element) {
        const spans = [...element.querySelectorAll('span')].reverse();
        const text = spans.find(s => s.textContent.trim())?.textContent.trim();
        return text || element.getAttribute('aria-label') || element.title || 'Neon';
    }

    function launcherIcon(element) {
        const icon = element.querySelector('i, svg');
        return icon ? icon.cloneNode(true) : null;
    }

    function ensureMobileMenu() {
        let root = document.getElementById(MOBILE_ID);
        if (root) return root;

        root = document.createElement('div');
        root.id = MOBILE_ID;
        root.hidden = true;
        root.innerHTML = `
            <button type="button" class="menu_button neon-core-mobile-toggle" aria-haspopup="true" aria-expanded="false" aria-label="Open Neon extensions">
                <span>Neon</span>
                <i class="fa-solid fa-chevron-up neon-core-mobile-chevron" aria-hidden="true"></i>
            </button>
            <div class="list-group neon-core-mobile-menu" role="menu" hidden></div>`;

        const toggle = root.querySelector('.neon-core-mobile-toggle');
        const menu = root.querySelector('.neon-core-mobile-menu');

        const close = () => {
            menu.hidden = true;
            toggle.setAttribute('aria-expanded', 'false');
            root.classList.remove('open');
        };
        const open = () => {
            positionMobileLauncher(root);
            buildMobileItems(menu, close);
            menu.hidden = false;
            toggle.setAttribute('aria-expanded', 'true');
            root.classList.add('open');
        };

        root._neonCoreClose = close;
        toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            menu.hidden ? open() : close();
        });
        document.addEventListener('pointerdown', (event) => {
            if (!menu.hidden && !root.contains(event.target)) close();
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && !menu.hidden) close();
        });
        window.addEventListener('resize', close);

        // Sit inside SillyTavern's chat column (#sheld) so its own drawers and popups still cover it.
        // Fall back to <body> if the layout isn't what we expect.
        const sheld = document.getElementById('sheld');
        if (sheld && getComputedStyle(sheld).position !== 'static') {
            sheld.appendChild(root);
        } else {
            root.classList.add('neon-core-mobile-fixed');
            document.body.appendChild(root);
        }
        watchBottomBar(root);
        return root;
    }

    // Place the button inside SillyTavern's bottom bar (#form_sheld), on the right end of the
    // last quick-reply row (e.g. beside Text/Contact), so it never covers the chat, the swipe
    // arrows, or anything drawn at the bottom of the newest message. If that row has no room
    // (or there are no quick replies), it sits 10px above the bar instead. ST's
    // --formSheldHeight can under-report the bar on iPhones, so positions are measured, not
    // read from it. A ResizeObserver on #form_sheld follows quick-reply and message-box changes;
    // no global observers or polling.
    const LAUNCHER_GAP_PX = 10;
    const LAUNCHER_ROW_SPACING_PX = 8;

    function lastQuickReplyRow(form) {
        const rows = [...form.querySelectorAll('#qr--bar .qr--buttons')]
            .filter(row => row.getBoundingClientRect().height > 0);
        return rows[rows.length - 1] || null;
    }

    function positionMobileLauncher(root) {
        const form = document.getElementById('form_sheld');
        if (!form || root.hidden) return;
        const formTop = form.getBoundingClientRect().top;
        if (!formTop) return;
        const fixed = root.classList.contains('neon-core-mobile-fixed');
        const container = fixed
            ? { bottom: window.innerHeight, right: window.innerWidth }
            : root.parentElement.getBoundingClientRect();
        const toggleRect = root.querySelector('.neon-core-mobile-toggle')?.getBoundingClientRect();
        const toggleWidth = toggleRect?.width || 72;
        const toggleHeight = toggleRect?.height || 28;
        const toggleLeft = container.right - LAUNCHER_GAP_PX - toggleWidth;

        let bottom = container.bottom - formTop + LAUNCHER_GAP_PX;
        let inBar = false;
        const row = lastQuickReplyRow(form);
        if (row) {
            const buttons = [...row.children].map(el => el.getBoundingClientRect()).filter(r => r.width > 0);
            const rowRect = row.getBoundingClientRect();
            const rowRight = buttons.length ? Math.max(...buttons.map(r => r.right)) : rowRect.left;
            if (rowRight + LAUNCHER_ROW_SPACING_PX <= toggleLeft) {
                const rowCenter = buttons.length
                    ? (Math.min(...buttons.map(r => r.top)) + Math.max(...buttons.map(r => r.bottom))) / 2
                    : rowRect.top + rowRect.height / 2;
                bottom = container.bottom - rowCenter - toggleHeight / 2;
                inBar = true;
            }
        }
        root.classList.toggle('neon-core-mobile-in-bar', inBar);
        root.style.setProperty('--neon-core-launcher-bottom', `${Math.max(0, Math.round(bottom))}px`);
    }

    function watchBottomBar(root) {
        const update = () => requestAnimationFrame(() => positionMobileLauncher(root));
        const form = document.getElementById('form_sheld');
        if (form && typeof ResizeObserver === 'function') new ResizeObserver(update).observe(form);
        window.addEventListener('resize', update);
        root._neonCorePosition = update;
        update();
    }

    function sortedLauncherEntries() {
        return [...launcherEntries.values()].sort((a, b) => {
            const ao = Number.isFinite(a.order) ? a.order : 999;
            const bo = Number.isFinite(b.order) ? b.order : 999;
            if (ao !== bo) return ao - bo;
            return String(a.id).localeCompare(String(b.id));
        });
    }

    function buildMobileItems(menu, close) {
        menu.replaceChildren();
        for (const entry of sortedLauncherEntries()) {
            const item = document.createElement('button');
            item.type = 'button';
            item.setAttribute('role', 'menuitem');
            item.className = 'list-group-item neon-core-mobile-item';
            const icon = launcherIcon(entry.element);
            if (icon) {
                icon.setAttribute('aria-hidden', 'true');
                const wrap = document.createElement('span');
                wrap.className = 'neon-core-mobile-icon';
                wrap.appendChild(icon);
                item.appendChild(wrap);
            }
            const label = document.createElement('span');
            label.textContent = launcherLabel(entry.element);
            item.appendChild(label);
            drawCount(item, countOf(entry.id));
            item.addEventListener('click', () => {
                close();
                entry.element.click();
            });
            menu.appendChild(item);
        }
    }

    function updateMobileMenu() {
        const root = ensureMobileMenu();
        root.hidden = launcherEntries.size === 0;
        const toggle = root.querySelector('.neon-core-mobile-toggle');
        drawCount(toggle, [...launcherEntries.keys()].reduce((n, id) => n + countOf(id), 0), toggle?.querySelector('.neon-core-mobile-chevron'));
        const menu = root.querySelector('.neon-core-mobile-menu');
        if (menu && !menu.hidden) buildMobileItems(menu, root._neonCoreClose);
        root._neonCorePosition?.();
    }

    // Hand a button back to its extension: out of the stack, onto <body>, where the
    // extension's own fixed-position CSS fallback applies again.
    function releaseLauncherElement(element) {
        if (!(element instanceof Element)) return;
        delete element.dataset.neonCoreLauncherId;
        drawCount(element, 0);
        if (element.parentElement?.id === LAUNCHER_STACK_ID) document.body.appendChild(element);
    }

    const launcher = Object.freeze({
        register(config) {
            if (!config || !config.id || !(config.element instanceof Element)) return;
            const entry = {
                id: String(config.id),
                order: Number(config.order ?? 999),
                element: config.element
            };
            const prior = launcherEntries.get(entry.id);
            if (prior && prior.element !== entry.element) releaseLauncherElement(prior.element);
            entry.element.dataset.neonCoreLauncherId = entry.id;
            for (const prop of ['position', 'right', 'bottom', 'top', 'left']) entry.element.style.removeProperty(prop);
            launcherEntries.set(entry.id, entry);
            drawCount(entry.element, countOf(entry.id));
            sortLauncherStack();
        },

        // The number of questions waiting there (0: no number). May come before register().
        setCount(id, n) {
            const key = String(id), count = Math.max(0, Math.floor(Number(n) || 0));
            if (countOf(key) === count) return;
            launcherCounts.set(key, count);
            const entry = launcherEntries.get(key);
            if (!entry) return;
            drawCount(entry.element, count);
            updateMobileMenu();
        },

        unregister(id) {
            const entry = launcherEntries.get(String(id));
            if (!entry) return;
            launcherEntries.delete(entry.id);
            releaseLauncherElement(entry.element);
            sortLauncherStack();
        },

        setOrder(id, order) {
            const entry = launcherEntries.get(String(id));
            if (!entry) return;
            entry.order = Number(order);
            sortLauncherStack();
        },

        refresh() {
            sortLauncherStack();
        },

        getEntries() {
            return [...launcherEntries.values()].map(({ id, order }) => ({ id, order }));
        }
    });

    ensureLauncherStack();

    // F15 (0.4.7): one Tone, one Pacing and one Length in the Neon preset. SillyTavern can't make
    // prompt toggles exclusive, so Core keeps exactly one module on in each group:
    // - switching one on switches the group's others off;
    // - switching the last one off switches the group's default back on;
    // - selecting or importing a preset (and start-up) keeps only the highest-priority one per
    //   group, or switches the default on in an empty group.
    // Only the on/off switches of the active (global) prompt order change, never prompt text or the
    // preset file. Modules are recognised by their fixed ids; presets without them (non-Neon
    // presets) are never touched, and overlays (neon-v2-overlay-*) stay stackable. Core stores
    // nothing. Without Core, the preset's own priority rule (P3) is the fallback.
    const PROMPT_GROUPS = [
        { name: 'Tone', prefix: 'neon-v2-tone-', priority: ['dead-dove', 'dark', 'standard'], fallback: 'standard' },
        { name: 'Pacing', prefix: 'neon-v2-pacing-', priority: ['slow-burn', 'natural'], fallback: 'natural' },
        { name: 'Length', prefix: 'neon-v2-length-', priority: ['x-large', 'large', 'medium', 'small', 'adaptive'], fallback: 'adaptive' },
    ];
    const GLOBAL_PROMPT_ORDER_ID = '100001';
    let applyingPromptGroups = false;

    function promptGroupOf(identifier) {
        return PROMPT_GROUPS.find(g => String(identifier || '').startsWith(g.prefix)) || null;
    }

    // Rank within a group: known modules by priority; any newer module with the prefix comes after them.
    function promptRank(group, identifier) {
        const i = group.priority.indexOf(String(identifier).slice(group.prefix.length));
        return i === -1 ? group.priority.length : i;
    }

    function activePromptSetup() {
        const context = ctx();
        const settings = context?.chatCompletionSettings;
        if (!settings || (context.mainApi && context.mainApi !== 'openai')) return null;
        const order = (Array.isArray(settings.prompt_order) ? settings.prompt_order : [])
            .find(o => String(o?.character_id) === GLOBAL_PROMPT_ORDER_ID)?.order;
        if (!Array.isArray(order)) return null;
        const names = new Map((settings.prompts || []).map(p => [p?.identifier, p?.name || p?.identifier]));
        return { context, order, names };
    }

    function promptToggleElement(identifier) {
        const rows = globalThis.document?.querySelectorAll?.('[data-pm-identifier]') || [];
        for (const row of rows) {
            if (row?.dataset?.pmIdentifier === identifier) return row.querySelector?.('.prompt-manager-toggle-action') || null;
        }
        return null;
    }

    // Flips one switch: through SillyTavern's own toggle button when the prompt list shows it
    // (SillyTavern then updates, redraws and saves), otherwise in the settings, then saved.
    function setPromptEnabled(setup, entry, enabled) {
        if (!!entry.enabled === enabled) return;
        const toggle = promptToggleElement(entry.identifier);
        if (toggle?.click) {
            applyingPromptGroups = true;
            try { toggle.click(); } finally { applyingPromptGroups = false; }
        }
        if (!!entry.enabled !== enabled) {
            entry.enabled = enabled;
            setup.context.saveSettingsDebounced?.();
        }
    }

    function promptGroupToast(message) {
        globalThis.toastr?.info?.(message, 'Neon Core', { timeOut: 6000 });
    }

    // changedId: the module the user just switched (it wins if it is now on).
    function enforcePromptGroups(changedId = null) {
        const setup = activePromptSetup();
        if (!setup) return;
        const changedGroup = changedId ? promptGroupOf(changedId) : null;
        for (const group of PROMPT_GROUPS) {
            if (changedGroup && group !== changedGroup) continue;
            const entries = setup.order.filter(e => promptGroupOf(e?.identifier) === group && setup.names.has(e.identifier));
            if (!entries.length) continue;
            const name = id => setup.names.get(id) || id;
            const on = entries.filter(e => e.enabled);
            if (on.length > 1) {
                const keep = on.find(e => e.identifier === changedId)
                    || [...on].sort((a, b) => promptRank(group, a.identifier) - promptRank(group, b.identifier))[0];
                const off = on.filter(e => e !== keep);
                off.forEach(e => setPromptEnabled(setup, e, false));
                promptGroupToast(`${name(keep.identifier)} is on, so ${off.map(e => name(e.identifier)).join(', ')} ${off.length > 1 ? 'were' : 'was'} switched off. Only one ${group.name} module can be on.`);
            } else if (on.length === 0) {
                const fallback = entries.find(e => e.identifier === group.prefix + group.fallback);
                if (!fallback) continue;
                setPromptEnabled(setup, fallback, true);
                promptGroupToast(`No ${group.name} module was on, so ${name(fallback.identifier)} was switched back on. One ${group.name} module is always on.`);
            }
        }
    }

    // SillyTavern's own toggle handler (on the button) runs first; this one sees the result.
    function onPromptToggleClick(event) {
        if (applyingPromptGroups) return;
        const target = event?.target;
        if (!target?.classList?.contains?.('prompt-manager-toggle-action')) return;
        const identifier = target.closest?.('[data-pm-identifier]')?.dataset?.pmIdentifier;
        if (!promptGroupOf(identifier)) return;
        enforcePromptGroups(identifier);
    }

    function bindPromptGroups() {
        globalThis.document?.addEventListener?.('click', onPromptToggleClick);
        const context = ctx();
        const eventType = context?.eventTypes?.OAI_PRESET_CHANGED_AFTER || context?.event_types?.OAI_PRESET_CHANGED_AFTER;
        if (eventType) context.eventSource?.on?.(eventType, () => enforcePromptGroups());
        enforcePromptGroups();
    }

    try { bindPromptGroups(); }
    catch (error) { console.warn('[Neon Core] One Tone/Pacing/Length could not start', error); }

    // ---------------------------------------------------------------------------------------
    // M0 (0.4.8): migration tools. Used by K1, A1 and G4 to move each extension's own data; M0
    // itself changes no data. Every step:
    // - runs at most once per object: a "done" mark is kept in the object (neonMigrations[step]);
    // - works on a copy, and only a step that finishes (and passes its check) is written back, in
    //   one go, so a failure, a skip or a closed tab leaves the old data exactly as it was;
    // - is skipped (and retried later) if the data changed while it was running;
    // - can save a backup of the old data first.
    // Data a step can't match is parked under "unmatched:<old key>", never deleted, and listed in
    // Core's settings drawer for the user to look at or delete.
    // Write back happens in place (the same object), so run a step before handing the object out.
    const MIGRATION_MARKS = 'neonMigrations';
    const UNMATCHED_PREFIX = 'unmatched:';
    const runningMigrations = new WeakMap();
    const reportedMigrationFailures = new Set();
    const migrationStores = new Map();

    const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

    function migrationFailed(owner, step, key, error) {
        const id = `${owner}|${step}|${key ?? ''}`;
        if (!reportedMigrationFailures.has(id)) {
            reportedMigrationFailures.add(id);
            console.warn(`[Neon Core] Migration ${owner}/${step}${key ? ` (${key})` : ''} did not run; the data was left as it was.`, error);
        }
        return { status: 'failed', error: String(error?.message ?? error) };
    }

    function isMigrationDone(target, step) {
        return !!(isPlainObject(target) && isPlainObject(target[MIGRATION_MARKS]) && target[MIGRATION_MARKS][step]);
    }

    function replaceContents(target, source) {
        for (const key of Object.keys(target)) delete target[key];
        Object.assign(target, source);
    }

    // run({ owner, step, target, key?, apply(draft), verify?(draft, original), backup? })
    // apply may change the draft and return nothing, { notes }, or { skip: 'reason' } (try again
    // later; no mark is written). verify returns true, or false / a reason to refuse the result.
    // Resolves to { status: 'applied' | 'done' | 'skipped' | 'busy' | 'failed', ... }. Never throws.
    async function runMigration({ owner, step, target, key = null, apply, verify = null, backup = false } = {}) {
        if (!owner || typeof owner !== 'string' || !step || typeof step !== 'string' || !isPlainObject(target) || typeof apply !== 'function') {
            return migrationFailed(owner || '?', step || '?', key, 'owner, step, target (an object) and apply are required');
        }
        if (isMigrationDone(target, step)) return { status: 'done' };
        // M1: a step paused for this data after a restore doesn't run until the user picks Run again.
        if (isHeld(owner, key, step)) return { status: 'held' };
        const running = runningMigrations.get(target) ?? new Set();
        if (running.has(step)) return { status: 'busy' };
        running.add(step);
        runningMigrations.set(target, running);
        try {
            const before = JSON.stringify(target);
            const draft = JSON.parse(before);
            const result = await apply(draft);
            if (result?.skip) return { status: 'skipped', reason: String(result.skip) };
            if (JSON.stringify(target) !== before) return { status: 'skipped', reason: 'the data changed while the step was running' };
            if (!isPlainObject(draft)) return migrationFailed(owner, step, key, 'the step left no data');
            if (verify) {
                const verdict = await verify(draft, JSON.parse(before));
                if (verdict !== true) return migrationFailed(owner, step, key, typeof verdict === 'string' ? verdict : 'the check after the step failed');
                if (JSON.stringify(target) !== before) return { status: 'skipped', reason: 'the data changed while the step was running' };
            }
            let backupId = null;
            if (backup) {
                backupId = saveBackup({ owner, step, key, data: JSON.parse(before) });
                if (!backupId) return migrationFailed(owner, step, key, 'the backup could not be saved');
            }
            draft[MIGRATION_MARKS] = { ...(isPlainObject(draft[MIGRATION_MARKS]) ? draft[MIGRATION_MARKS] : {}), [step]: { at: Date.now(), core: VERSION } };
            replaceContents(target, draft);
            ctx()?.saveSettingsDebounced?.();
            console.info(`[Neon Core] Migration ${owner}/${step}${key ? ` (${key})` : ''} done.`);
            return { status: 'applied', notes: result?.notes ?? null, backupId };
        } catch (error) {
            return migrationFailed(owner, step, key, error);
        } finally {
            running.delete(step);
        }
    }

    // The same as run, for a step that finishes straight away (K1 moves records before an extension
    // reads them, so it can't wait). Nothing else can run in between, so there is no "busy" or
    // "changed meanwhile". Returns the result instead of a promise. Never throws.
    function runMigrationSync({ owner, step, target, key = null, apply, verify = null, backup = false } = {}) {
        if (!owner || typeof owner !== 'string' || !step || typeof step !== 'string' || !isPlainObject(target) || typeof apply !== 'function') {
            return migrationFailed(owner || '?', step || '?', key, 'owner, step, target (an object) and apply are required');
        }
        if (isMigrationDone(target, step)) return { status: 'done' };
        // M1: a step paused for this data after a restore doesn't run until the user picks Run again.
        if (isHeld(owner, key, step)) return { status: 'held' };
        try {
            const before = JSON.stringify(target);
            const draft = JSON.parse(before);
            const result = apply(draft);
            if (typeof result?.then === 'function') return migrationFailed(owner, step, key, 'runSync needs a step that finishes straight away');
            if (result?.skip) return { status: 'skipped', reason: String(result.skip) };
            if (!isPlainObject(draft)) return migrationFailed(owner, step, key, 'the step left no data');
            if (verify) {
                const verdict = verify(draft, JSON.parse(before));
                if (verdict !== true) return migrationFailed(owner, step, key, typeof verdict === 'string' ? verdict : 'the check after the step failed');
            }
            let backupId = null;
            if (backup) {
                backupId = saveBackup({ owner, step, key, data: JSON.parse(before) });
                if (!backupId) return migrationFailed(owner, step, key, 'the backup could not be saved');
            }
            draft[MIGRATION_MARKS] = { ...(isPlainObject(draft[MIGRATION_MARKS]) ? draft[MIGRATION_MARKS] : {}), [step]: { at: Date.now(), core: VERSION } };
            replaceContents(target, draft);
            ctx()?.saveSettingsDebounced?.();
            console.info(`[Neon Core] Migration ${owner}/${step}${key ? ` (${key})` : ''} done.`);
            return { status: 'applied', notes: result?.notes ?? null, backupId };
        } catch (error) {
            return migrationFailed(owner, step, key, error);
        }
    }

    // Backups of data from before a step, in extensionSettings.neonCore.backups. Created only when
    // a step asks for one; the settings drawer can download them or remove them.
    function backupStore(create) {
        const root = getRoot(create);
        if (!root) return null;
        if (!isPlainObject(root.backups)) {
            if (!create) return null;
            root.backups = {};
        }
        return root.backups;
    }

    // 0.5.7: backups saved together (group) are restored together; the lead is the one the drawer lists.
    function saveBackup({ owner, step, key = null, data, restoreOf = null, heldAtSave = null, group = null, groupLead = false, label = null, noPause = false, combined = null } = {}) {
        try {
            const store = backupStore(true);
            if (!store || !owner || !step) return null;
            const text = JSON.stringify(data ?? null);
            const base = `${owner}:${step}:${Date.now().toString(36)}`;
            let id = base;
            for (let n = 2; store[id]; n++) id = `${base}:${n}`;
            store[id] = { id, owner, step, key, at: Date.now(), core: VERSION, size: text.length, ...(restoreOf ? { restoreOf } : {}), ...(Array.isArray(heldAtSave) ? { heldAtSave: clone(heldAtSave) } : {}), ...(group ? { group: String(group), ...(groupLead ? { groupLead: true } : {}) } : {}), ...(label ? { label: String(label) } : {}), ...(noPause ? { noPause: true } : {}), ...(isPlainObject(combined) ? { combined: clone(combined) } : {}), dataText: text };
            save();
            refreshDrawerSoon();
            return id;
        } catch (error) {
            console.warn('[Neon Core] A migration backup could not be saved.', error);
            return null;
        }
    }

    function listBackups(owner = null) {
        return Object.values(backupStore(false) ?? {})
            .filter(b => isPlainObject(b) && (!owner || b.owner === owner))
            .map(({ data, dataText, ...meta }) => clone(meta))
            .sort((a, b) => (a.at || 0) - (b.at || 0) || String(a.id).localeCompare(String(b.id)));
    }

    function removeBackup(id) {
        const store = backupStore(false);
        if (!store?.[id]) return false;
        delete store[id];
        save();
        refreshDrawerSoon();
        return true;
    }

    function removeAllBackups() {
        const root = getRoot(false);
        if (!root || !isPlainObject(root.backups) || !Object.keys(root.backups).length) return 0;
        const count = Object.keys(root.backups).length;
        root.backups = {};
        save();
        refreshDrawerSoon();
        return count;
    }

    // ---------------------------------------------------------------------------------------
    // M1 (0.4.10): Restore. A backup goes back exactly as it was, into the same chat (its key) of
    // the extension that made it:
    // - the current data is saved as a new backup first ("restore", with restoreOf), so a restore
    //   can always be undone by restoring that one;
    // - the update that made the backup is paused for that chat (neonCore.held), or it would run
    //   again and undo the restore. Run again lifts the pause. Undoing a restore lifts it too;
    // - the extension is told (its registerStore onRestore), so it can redraw.
    // Restore needs the extension running (its store registered with chat.registerStore).
    const heldId = (owner, key, step) => `${owner}|${key ?? ''}|${step}`;

    function heldStore(create) {
        const root = getRoot(create);
        if (!root) return null;
        if (!isPlainObject(root.held)) {
            if (!create) return null;
            root.held = {};
        }
        return root.held;
    }

    function isHeld(owner, key, step) {
        return !!heldStore(false)?.[heldId(owner, key, step)];
    }

    function listHeld() {
        return Object.values(heldStore(false) ?? {}).filter(isPlainObject).map(clone)
            .sort((a, b) => (a.at || 0) - (b.at || 0));
    }

    function notifyRestored(owner, key) {
        try { chatStores.get(owner)?.onRestore?.(key ?? null); }
        catch (error) { console.warn(`[Neon Core] ${owner} could not redraw after a restore.`, error); }
    }

    // Lets a paused update run again for that chat (the next time the extension reads it).
    function releaseHeld(owner, key, step) {
        const held = heldStore(false);
        const id = heldId(owner, key, step);
        if (!held?.[id]) return false;
        delete held[id];
        save();
        notifyRestored(owner, key);
        return true;
    }

    // The pauses for one chat of one extension.
    function heldFor(owner, key) {
        return Object.values(heldStore(false) ?? {}).filter(h => isPlainObject(h) && h.owner === owner && (h.key ?? null) === (key ?? null)).map(clone);
    }

    // A backup of this chat holding exactly this data ("Undo restore" entries first), or null.
    function sameBackupAs(owner, key, data) {
        const text = JSON.stringify(data ?? null);
        const list = Object.values(backupStore(false) ?? {}).filter(b => isPlainObject(b) && b.owner === owner && (b.key ?? null) === (key ?? null));
        return list.filter(b => b.step === 'restore').concat(list.filter(b => b.step !== 'restore'))
            .find(b => b.size === text.length && backupText(b) === text) || null;
    }

    // 0.5.7: the backups of one group, the lead first.
    function groupMembers(group) {
        return Object.values(backupStore(false) ?? {}).filter(b => isPlainObject(b) && b.group === group)
            .sort((a, b) => Number(!!b.groupLead) - Number(!!a.groupLead) || String(a.id).localeCompare(String(b.id)));
    }

    // Puts every backup of a group back together. Nothing changes unless every part's extension is
    // running. What you have now is saved first as one grouped "Undo restore".
    function restoreGroup(group) {
        const members = groupMembers(group);
        if (!members.length) return { status: 'failed', error: 'there is no such backup' };
        const missing = members.find(b => !chatStores.has(b.owner));
        if (missing) return { status: 'failed', error: `${ownerLabel(missing.owner)} isn't running` };
        const safetyGroup = `restore:${Date.now().toString(36)}`;
        // Core's list of people goes back first, and each extension is told only once everything is
        // back (an extension redrawing earlier would read its data against the wrong list).
        const order = [...members].sort((a, b) => Number(b.owner === PEOPLE_OWNER) - Number(a.owner === PEOPLE_OWNER));
        const results = order.map(b => restoreBackup(b.id, { member: true, safetyGroup, lead: !!b.groupLead }));
        for (const b of order) notifyRestored(b.owner, b.key);
        const failed = results.find(r => r.status !== 'restored');
        if (failed) return failed;
        return { status: 'restored', group: safetyGroup, parts: members.length };
    }

    function restoreBackup(id, { member = false, safetyGroup = null, lead = false } = {}) {
        const backup = backupStore(false)?.[id];
        if (!isPlainObject(backup)) return { status: 'failed', error: 'there is no such backup' };
        if (backup.group && !member) return restoreGroup(backup.group);
        const reg = chatStores.get(backup.owner);
        if (!reg) return { status: 'failed', error: `${ownerLabel(backup.owner)} isn't running` };
        let store = null;
        try { store = reg.getStore(); } catch { store = null; }
        if (!isPlainObject(store)) return { status: 'failed', error: `${ownerLabel(backup.owner)}'s data can't be read` };
        if (backup.key && !isPlainObject(store.chats)) store.chats = {};
        const current = backup.key ? store.chats[backup.key] : store;
        const holdsNow = heldFor(backup.owner, backup.key);
        let safetyId = null;
        let reused = null;
        if (current !== undefined) {
            // 0.5.4: what you have now is saved once. When it is exactly a backup already in the list
            // (for example a backup you restored and haven't changed since), nothing new is saved; an
            // "Undo restore" entry holding it is pointed at this restore instead.
            const same = member ? null : sameBackupAs(backup.owner, backup.key, current);
            if (member) {
                safetyId = saveBackup({ owner: backup.owner, step: 'restore', key: backup.key, data: clone(current), restoreOf: { step: backup.step, backupId: id }, group: safetyGroup, groupLead: lead, noPause: true });
                if (!safetyId) return { status: 'failed', error: 'the current data could not be backed up, so nothing was restored' };
            } else if (same?.step === 'restore') {
                same.restoreOf = { step: backup.step, backupId: id };
                same.heldAtSave = clone(holdsNow);
                reused = same.id;
            } else if (same) reused = same.id;
            else {
                safetyId = saveBackup({ owner: backup.owner, step: 'restore', key: backup.key, data: clone(current), restoreOf: { step: backup.step, backupId: id }, heldAtSave: holdsNow });
                if (!safetyId) return { status: 'failed', error: 'the current data could not be backed up, so nothing was restored' };
            }
        }
        const data = backupData(backup);
        if (backup.key) {
            if (data === null || data === undefined) delete store.chats[backup.key];
            else store.chats[backup.key] = data;
        } else if (isPlainObject(data)) replaceContents(store, data);
        else return { status: 'failed', error: 'the backup holds no data' };
        const held = heldStore(true);
        // 0.5.7: a backup that isn't from an update (e.g. "same person") pauses nothing.
        if (backup.noPause || member || backup.step === 'deleted-chat') { /* no pause */ }
        else if (backup.restoreOf && !Array.isArray(backup.heldAtSave)) delete held[heldId(backup.owner, backup.key, backup.restoreOf.step)];
        else {
            // 0.5.4: the pauses follow the data put back. A backup from before an update pauses only
            // that update for this chat (the data has every earlier one); "Undo restore" puts back the
            // pauses there were when it was saved.
            for (const h of heldFor(backup.owner, backup.key)) delete held[heldId(backup.owner, backup.key, h.step)];
            const next = backup.restoreOf ? backup.heldAtSave : [{ owner: backup.owner, key: backup.key ?? null, step: backup.step, at: Date.now(), backupId: id }];
            for (const h of next) held[heldId(backup.owner, backup.key, h.step)] = clone(h);
        }
        save();
        ctx()?.saveSettingsDebounced?.();
        console.info(`[Neon Core] Restored ${ownerLabel(backup.owner)} data${backup.key ? ` for ${recordLabel(backup.key)}` : ''} from before ${stepLabel(backup)}.`);
        if (!member) notifyRestored(backup.owner, backup.key);
        refreshDrawerSoon();
        return { status: 'restored', safetyId, reused };
    }

    const backups = Object.freeze({
        save: saveBackup,
        list: listBackups,
        // B2: the data comes back as before (a fresh copy), whatever form it is saved in.
        get: id => { const b = backupStore(false)?.[id]; if (!isPlainObject(b)) return null; const { dataText, data, ...meta } = b; return { ...clone(meta), data: backupData(b) }; },
        remove: removeBackup,
        removeAll: removeAllBackups,
        restore: restoreBackup,
        // 0.5.7: the same question the drawer asks before Restore (null for no such backup).
        question: id => { const b = backupStore(false)?.[id]; return isPlainObject(b) ? restoreQuestion(b) : null; }
    });

    // Parks chats[key] under "unmatched:<key>" (never deletes it) and records why. Returns the new key.
    function parkUnmatched({ owner, chats, key, reason } = {}) {
        if (!isPlainObject(chats) || !key || !isPlainObject(chats[key])) return null;
        if (key.startsWith(UNMATCHED_PREFIX)) return key;
        const base = `${UNMATCHED_PREFIX}${key}`;
        let target = base;
        for (let n = 2; chats[target]; n++) target = `${base}:${n}`;
        const bucket = chats[key];
        bucket.neonUnmatched = { owner: owner || null, from: key, reason: String(reason || 'could not be matched to a chat'), at: Date.now() };
        chats[target] = bucket;
        delete chats[key];
        ctx()?.saveSettingsDebounced?.();
        return target;
    }

    function listUnmatched(chats) {
        if (!isPlainObject(chats)) return [];
        return Object.keys(chats).filter(k => k.startsWith(UNMATCHED_PREFIX)).sort().map(key => ({
            key,
            from: chats[key]?.neonUnmatched?.from ?? key.slice(UNMATCHED_PREFIX.length),
            reason: chats[key]?.neonUnmatched?.reason ?? '',
            at: chats[key]?.neonUnmatched?.at ?? null
        }));
    }

    // Each extension that parks data registers its store, so the drawer can list it:
    // registerStore(owner, { label, getChats }), where getChats() returns that extension's chats object.
    function registerMigrationStore(owner, { label, getChats } = {}) {
        if (!owner || typeof getChats !== 'function') return false;
        migrationStores.set(owner, { owner, label: label || owner, getChats });
        return true;
    }

    function storeChats(store) {
        try { return store.getChats(); } catch { return null; }
    }

    function allUnmatched() {
        return [...migrationStores.values()].flatMap(store => listUnmatched(storeChats(store)).map(item => ({ ...item, owner: store.owner, label: store.label })));
    }

    // Deletes one parked item. Only the settings drawer calls this, after the user confirms.
    function deleteUnmatched(owner, key) {
        const store = migrationStores.get(owner);
        const chats = store && storeChats(store);
        if (!chats || !String(key).startsWith(UNMATCHED_PREFIX) || !chats[key]) return false;
        delete chats[key];
        ctx()?.saveSettingsDebounced?.();
        return true;
    }

    const migrations = Object.freeze({
        version: 1,
        run: runMigration,
        runSync: runMigrationSync,
        isDone: isMigrationDone,
        backups,
        parkUnmatched,
        listUnmatched,
        registerStore: registerMigrationStore,
        isHeld,
        held: listHeld,
        release: releaseHeld
    });

    // The settings drawer (Extensions panel): migration backups and data that couldn't be matched.
    const escapeHtml = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const formatSize = chars => (chars >= 1048576 ? `${(chars / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(chars / 1024))} KB`);

    const OWNER_NAMES = { neon_digital: 'Neon Digital', neon_pregnancy: 'Neon Pregnancy', neon_family: 'Neon Family' };
    const ownerLabel = owner => chatStores.get(owner)?.label || OWNER_NAMES[owner] || String(owner || 'Neon');
    const stepLabel = backup => (backup.step === 'restore' ? 'a restore' : `the ${String(backup.step).toUpperCase()} update`);
    const formatWhen = at => {
        try { return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
        catch { return new Date(at).toISOString(); }
    };
    // 0.5.4: the drawer's shorter time, e.g. "Nov 27, 4:05 PM".
    const formatTime = at => {
        try { return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
        catch { return new Date(at).toISOString(); }
    };
    const chatLabel = key => (key ? recordLabel(key) : 'all chats');
    const isUndoEntry = b => b.step === 'restore' || !!b.restoreOf;
    const countText = d => (d && Number.isFinite(d.count) ? `${d.count} ${d.count === 1 ? (d.one || 'item') : (d.many || 'items')}` : '');

    // What a chat's data holds, in the owning extension's words (its describe hook), or null.
    function describeData(owner, data) {
        const reg = chatStores.get(owner);
        if (!reg?.describe || data === undefined || data === null) return null;
        try {
            const d = reg.describe(clone(data));
            return d && Number.isFinite(d.count) ? d : null;
        } catch { return null; }
    }

    function currentRecord(owner, key) {
        const reg = chatStores.get(owner);
        if (!reg) return undefined;
        try {
            const store = reg.getStore();
            return key ? store?.chats?.[key] : store;
        } catch { return undefined; }
    }

    // What putting this backup back would remove (the owning extension's restoreLoss hook), or null.
    function restoreLossFor(backup) {
        const reg = chatStores.get(backup.owner);
        if (!reg?.restoreLoss) return null;
        const current = currentRecord(backup.owner, backup.key);
        if (current === undefined) return null;
        try {
            const loss = reg.restoreLoss(backupData(backup) ?? null, clone(current));
            return loss && Number.isFinite(loss.count) ? loss : null;
        } catch { return null; }
    }

    // 0.5.10 (decided 2026-11-29): which update a backup was saved before, in plain words. The
    // extension's own names first (registerStore's stepLabels), then the ones Core knows (also for an
    // extension that isn't running, or saved its backups before it named them), else the step's code.
    const DELETED_PERSON = 'deleted-person'; // PL1: the copy saved by Delete permanently
    const UPDATE_NAMES = {
        k1: 'Neon Core 0.4.9: permanent chat IDs', names1: 'Neon Core 0.5.5: shorter forms of names',
        'neon_digital:a1': 'Digital 0.6.0: people from Neon Core', 'neon_digital:g4d': 'Digital 0.7.0: one conversation store', 'neon_digital:g4f': 'Digital 0.7.2: Activity from texts',
        'neon_digital:a8': 'Digital 0.8.5: smaller saved data', 'neon_digital:lt1': 'Digital 0.8.7: group chats & photos (test build)', 'neon_digital:lt1b': 'Digital 0.8.7: group chats & photos', 'neon_digital:l8': 'Digital 0.8.27: knowledge moved to Neon Core',
        'neon_pregnancy:l6': 'Pregnancy 0.4.9: links to people', 'neon_pregnancy:l7': "Pregnancy 0.5.0: Neon Core's story clock", 'neon_family:l6': 'Family 0.1.8: links to people',
    };
    const updateName = b => chatStores.get(b.owner)?.stepLabels?.[b.step] || UPDATE_NAMES[`${b.owner}:${b.step}`] || UPDATE_NAMES[b.step] || String(b.step || 'an update').toUpperCase();
    const backupTitle = b => (b.step === DELETED_PERSON ? `Undo: delete ${b.label || 'a person'} · ${formatTime(b.at)}`
        : b.step === 'same-person' ? `Undo: same person · ${b.label || 'two people'} · ${formatTime(b.at)}`
        : b.step === 'deleted-chat' ? `Data for a deleted chat · ${formatTime(b.at)}`
        : isUndoEntry(b) ? `Undo restore · puts back what you had at ${formatTime(b.at)}` : `Saved before an update (${updateName(b)}) · ${formatTime(b.at)}`) + (b.imported ? ' (imported)' : '');

    // The confirmation for Restore: what comes back, what is removed, how to undo it, and the pause.
    function restoreQuestion(backup) {
        const owner = ownerLabel(backup.owner);
        if (backup.group) {
            // 0.5.7: a group (e.g. "same person") is put back as a whole.
            const parts = groupMembers(backup.group).map(b => ownerLabel(b.owner)).join(' and ');
            const loss = restoreLossFor(backup);
            const deleted = backup.step === DELETED_PERSON;
            const lines = [deleted
                ? `Bring back ${backup.label || 'the deleted person'}: put back ${parts} for "${chatLabel(backup.key)}" as they were at ${formatTime(backup.at)}?`
                : backup.step === 'same-person'
                ? `Undo "same person" (${backup.label || 'two people'}): put back ${parts} for "${chatLabel(backup.key)}" as they were at ${formatTime(backup.at)}?`
                : `Undo restore: put back ${parts} for "${chatLabel(backup.key)}" as they were at ${formatTime(backup.at)}?`];
            if (loss && loss.count > 0) {
                const kinds = (loss.parts || []).filter(p => p && p.count > 0).map(p => `${p.count} ${p.label}`).join(', ');
                lines.push(`${countText(loss)} added in ${owner} since then${kinds ? ` (${kinds})` : ''} will be removed. "Undo restore" brings them back.`);
            }
            if (deleted) lines.push('Anything else you changed there since then goes back too.');
            lines.push('What you have now is saved first as "Undo restore", so you can put it back. Nothing is paused.');
            return lines.join('\n\n');
        }
        const chatName = chatLabel(backup.key);
        const holds = countText(describeData(backup.owner, backupData(backup)));
        const loss = restoreLossFor(backup);
        const undo = isUndoEntry(backup);
        const current = currentRecord(backup.owner, backup.key);
        const same = current !== undefined ? sameBackupAs(backup.owner, backup.key, current) : null;
        const keeper = same && same.id !== backup.id ? `"${isUndoEntry(same) ? 'Undo restore' : `Saved before an update · ${formatTime(same.at)}`}"` : '"Undo restore"';
        const lines = [undo
            ? `Undo restore: put back what ${owner} had for "${chatName}" at ${formatTime(backup.at)}${holds ? ` (${holds})` : ''}?`
            : `Restore ${owner}'s data for "${chatName}" to what was saved before an update on ${formatTime(backup.at)}${holds ? ` (${holds})` : ''}?`];
        if (loss && loss.count > 0) {
            const parts = (loss.parts || []).filter(p => p && p.count > 0).map(p => `${p.count} ${p.label}`).join(', ');
            lines.push(`${countText(loss)} added in ${owner} since then${parts ? ` (${parts})` : ''} will be removed. ${keeper} brings them back.`);
        } else if (loss) lines.push(`Nothing you added in ${owner} since then is removed.`);
        if (same && same.id === backup.id) lines.push('This is already what you have now, so nothing new is saved.');
        else if (same) lines.push(`What you have now is already in the list (${keeper}), so nothing new is saved.`);
        else lines.push('What you have now is saved first as "Undo restore", so you can put it back.');
        if (!undo) lines.push(`${owner} then pauses in this chat until you choose Run again (Extensions → Neon Backups → Paused updates).`);
        else if (Array.isArray(backup.heldAtSave) && backup.heldAtSave.length) lines.push(`${owner} is paused in this chat again, as it was then, until you choose Run again.`);
        else lines.push(`${owner} is no longer paused in this chat.`);
        return lines.join('\n\n');
    }

    function buildMigrationSettingsHtml() {
        // 0.5.7: a group of backups is listed once, as its lead.
        const saved = listBackups().filter(b => !b.group || b.groupLead);
        const store = backupStore(false) ?? {};
        const groupSize = b => (b.group ? groupMembers(b.group).reduce((n, m) => n + (m.size || 0), 0) : (b.size || 0));
        const parked = allUnmatched();
        const paused = listHeld();
        const size = saved.reduce((sum, b) => sum + groupSize(b), 0);
        let openKey = null;
        try { openKey = publicChatInfo()?.key ?? null; } catch { openKey = null; }
        const backupLine = b => {
            const running = chatStores.has(b.owner);
            const facts = [countText(describeData(b.owner, backupData(store[b.id]))), formatSize(groupSize(b))].filter(Boolean).join(' · ');
            return `<li><span>${escapeHtml(backupTitle(b))}<br><small>${escapeHtml(facts)}${running ? '' : ` · ${escapeHtml(ownerLabel(b.owner))} isn't running, so this can only be downloaded`}</small></span>`
                // Not running: SillyTavern's own "disabled" class as well as the attribute, because themes style
                // .menu_button:not(.disabled) (a disabled attribute alone still looks clickable there).
                + `<span class="neon-core-buttons"><button type="button" class="menu_button${running ? '' : ' disabled'}" data-neon-core-action="restore-backup" data-id="${escapeHtml(b.id)}"${running ? '' : ` disabled aria-disabled="true" title="${escapeHtml(ownerLabel(b.owner))} isn&#39;t running"`}>Restore</button>`
                + `<button type="button" class="menu_button" data-neon-core-action="download-backup" data-id="${escapeHtml(b.id)}" title="${escapeHtml(isUndoEntry(b) ? 'Saved when you restored a backup' : `Saved before ${stepLabel(b)}`)}">Download</button>`
                + (b.imported ? `<button type="button" class="menu_button" data-neon-core-action="remove-imported" data-id="${escapeHtml(b.id)}" title="Imported from ${escapeHtml(b.imported.file || 'a file')}">Remove</button>`
                    : b.step === DELETED_PERSON ? `<button type="button" class="menu_button" data-neon-core-action="remove-person-copy" data-id="${escapeHtml(b.id)}" title="Removes this copy for good">Remove</button>` : '') + '</span></li>';
        };
        // 0.5.4: one group per chat, newest first (the open chat first), its newest backup shown and the
        // older ones folded away.
        const groups = new Map();
        for (const b of [...saved].reverse()) {
            const id = `${b.owner}|${b.key ?? ''}`;
            if (!groups.has(id)) groups.set(id, []);
            groups.get(id).push(b);
        }
        const ordered = [...groups.values()].sort((a, b) => Number(b[0].key === openKey && !!openKey) - Number(a[0].key === openKey && !!openKey));
        // M2 fix: a chat's "Undo: same person" entries are always shown (newest first), with its newest
        // other backup (e.g. "Undo restore") below them; the rest is folded away.
        const groupHtml = all => {
            const first = all[0];
            const now = countText(describeData(first.owner, currentRecord(first.owner, first.key)));
            const undo = b => b.step === 'same-person' || b.step === DELETED_PERSON;
            const shown = [...all.filter(undo), ...all.filter(b => !undo(b)).slice(0, 1)];
            const list = [...shown, ...all.filter(b => !shown.includes(b))];
            const visible = shown.length;
            const older = list.length - visible;
            return `<div class="neon-core-backup-chat"><div class="neon-core-backup-chat-name"><b>${escapeHtml(chatLabel(first.key))}</b>${first.key && first.key === openKey ? ' <small>(open now)</small>' : ''}<br><small>${escapeHtml(ownerLabel(first.owner))}${now ? ` · now ${escapeHtml(now)}` : ''}</small></div>`
                + `<ul class="neon-core-backups">${list.slice(0, visible).map(backupLine).join('')}</ul>`
                + (older ? `<details class="neon-core-older"><summary>${older} older backup${older === 1 ? '' : 's'}</summary><ul class="neon-core-backups">${list.slice(visible).map(backupLine).join('')}</ul></details>` : '')
                + '</div>';
        };
        const backupsHtml = saved.length
            ? `<p>${saved.length} backup${saved.length === 1 ? '' : 's'} for ${groups.size} chat${groups.size === 1 ? '' : 's'} (${formatSize(size)}). Each chat shows its newest, and every "Undo: same person" and "Undo: delete"; older ones are folded away.</p>
               ${ordered.map(groupHtml).join('')}
               ${olderBackupsHtml()}
               <div class="neon-core-settings-actions"><button type="button" class="menu_button" data-neon-core-action="download-backups">Download backups</button><button type="button" class="menu_button" data-neon-core-action="remove-backups">Remove all backups</button><button type="button" class="menu_button" data-neon-core-action="import-backup">Import backup file…</button></div>`
            : '<p>No backups. Neon makes one before an update changes a chat\'s data.</p><div class="neon-core-settings-actions"><button type="button" class="menu_button" data-neon-core-action="import-backup">Import backup file…</button></div>';
        const pausedHtml = paused.length
            ? `<h4>Paused updates</h4><ul class="neon-core-backups">${paused.map(h => `<li><span>${escapeHtml(String(h.step).toUpperCase())} is paused for <b>${escapeHtml(ownerLabel(h.owner))}</b>: ${escapeHtml(chatLabel(h.key))}<br><small>Since its data was restored · ${escapeHtml(formatWhen(h.at))}</small></span><span class="neon-core-buttons"><button type="button" class="menu_button" data-neon-core-action="run-again" data-owner="${escapeHtml(h.owner)}" data-key="${escapeHtml(h.key ?? '')}" data-step="${escapeHtml(h.step)}">Run again</button></span></li>`).join('')}</ul>`
            : '';
        const parkedHtml = parked.length
            ? `<ul class="neon-core-unmatched">${parked.map(item => `<li><span><b>${escapeHtml(item.label)}</b>: ${escapeHtml(recordLabel(item.from))}<br><small>${escapeHtml(item.reason)}</small></span><button type="button" class="menu_button" data-neon-core-action="delete-unmatched" data-owner="${escapeHtml(item.owner)}" data-key="${escapeHtml(item.key)}">Delete</button></li>`).join('')}</ul>`
            : '<p>None. Data an update can\'t match to a chat is kept here instead of being deleted.</p>';
        return `<div class="neon-core-settings-body">
            <p><small>Neon Core v${escapeHtml(VERSION)}</small></p>
            <h4>Backups</h4><p class="neon-core-backups-note"><small>Copies of your Neon Extension Data (the data inside the extensions you use), saved before an update. Your story chats are never changed and aren&#39;t stored here. Restore only if something looks wrong.</small></p>${backupsHtml}${pausedHtml}
            <h4>Data that couldn't be matched</h4>${parkedHtml}
            <h4>Data for deleted chats</h4>${deletedChatsHtml()}
        </div>`;
    }

    // Downloads every backup, or only the one with this id.
    function downloadBackups(id = null) {
        const store = backupStore(false);
        if (!store || !Object.keys(store).length || (id && !store[id])) return false;
        const blob = new Blob([JSON.stringify(exportBackups(id ? [store[id]] : Object.values(store).filter(isPlainObject)), null, 2)], { type: 'application/json' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        const name = id ? `neon-backup-${String(store[id].owner).replace(/^neon_/, '')}-${store[id].step}` : 'neon-backups';
        link.download = `${name}-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        return true;
    }

    // ---------------------------------------------------------------------------------------
    // C2a (0.5.6): "Clean up data for deleted chats". Neon keeps each chat's data under that chat's
    // permanent ID (K1), so data for a chat deleted in SillyTavern stays in settings.json for good.
    // The check asks SillyTavern for every chat that exists (each character's chats with their
    // permanent IDs, and every group's chats) and finds Neon records that belong to none of them:
    // - "id:<ID>" (and hand copies "id:<ID>|…"): gone when no existing chat has that ID;
    // - older records under a chat's name ("chat:<name>", "stale:<name>:<ID|no-id>"): gone when no
    //   existing chat has that name (and, for a stale record, that ID);
    // - "fallback:…" (from the old home-screen bug, never a chat): always gone;
    // - "unmatched:…" stays in its own list; anything else is kept (not sure).
    // If SillyTavern's list can't be read completely, nothing counts as gone. Records are removed
    // only after the user confirms, and only after a file holding exactly them is downloaded. Only
    // Neon's own records are touched (each extension's store as it registered it, Core's list of
    // people and Core's own old module records); never a chat file, never a chat that exists.
    let deletedChatsScan = null; // { status: 'scanning' | 'done' | 'failed', at, gone, keptUnsure, error }

    async function existingChats() {
        const context = ctx();
        const headers = typeof context?.getRequestHeaders === 'function' ? context.getRequestHeaders() : { 'Content-Type': 'application/json' };
        const post = async (url, body) => {
            const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
            if (!response?.ok) throw new Error(`${url} answered ${response?.status ?? 'nothing'}`);
            return response.json();
        };
        const ids = new Set();
        const names = new Set();
        const avatars = new Set((Array.isArray(context?.characters) ? context.characters : []).map(x => x?.avatar).filter(Boolean));
        for (const character of Array.isArray(context?.characters) ? context.characters : []) {
            if (!character?.avatar) continue;
            const list = await post('/api/characters/chats', { avatar_url: character.avatar, metadata: true });
            // { error: true } means this character has no chats folder: no chats.
            if (!Array.isArray(list)) { if (list?.error) continue; throw new Error('a character\'s chat list could not be read'); }
            for (const chat of list) {
                const name = String(chat?.file_name ?? '').replace(/\.jsonl$/, '');
                if (name) names.add(name);
                const id = chat?.chat_metadata?.integrity;
                if (typeof id === 'string' && id.trim()) ids.add(id.trim());
            }
        }
        for (const group of Array.isArray(context?.groups) ? context.groups : []) {
            for (const chatId of Array.isArray(group?.chats) ? group.chats : []) {
                names.add(String(chatId));
                const lines = await post('/api/chats/group/get', { id: chatId });
                if (!Array.isArray(lines)) throw new Error('a group chat could not be read');
                const id = lines[0]?.chat_metadata?.integrity;
                if (typeof id === 'string' && id.trim()) ids.add(id.trim());
            }
        }
        // The open chat always exists, whatever the lists said.
        const open = currentChatInfo();
        if (open?.id) ids.add(open.id);
        if (open?.file) names.add(String(open.file));
        return { ids, names, avatars };
    }

    // Every Neon store of per-chat records Core may clean: the registered stores, plus Core's own
    // old module records (state.*, unused today).
    function cleanableStores() {
        const out = [];
        for (const reg of chatStores.values()) {
            let chats = null;
            try { chats = reg.getStore()?.chats; } catch { chats = null; }
            if (isPlainObject(chats)) out.push({ owner: reg.owner, label: reg.label, chats });
        }
        const modules = getRoot(false)?.modules;
        for (const [id, bucket] of Object.entries(isPlainObject(modules) ? modules : {})) {
            if (id === PEOPLE_MODULE || id === SCENE_MODULE || id === KNOW_MODULE || !isPlainObject(bucket?.chats)) continue;
            out.push({ owner: `neon_core_module:${id}`, label: `Neon Core (old ${id} records)`, chats: bucket.chats });
        }
        return out;
    }

    // "gone", "keep" or "unsure" for one record key, given the chats that exist.
    function deletedChatVerdict(key, live) {
        const k = String(key);
        if (k.startsWith(UNMATCHED_PREFIX)) return 'keep';
        if (k.startsWith('fallback:')) return 'gone';
        if (k.startsWith(ID_PREFIX)) {
            const id = k.slice(ID_PREFIX.length).split('|')[0];
            if (live.ids.has(id)) return 'keep';
            // A chat of a character that no longer exists may still be on disk (SillyTavern can keep a
            // deleted character's chats, and they come back with the character): not sure, kept.
            const owner = chatIndex(false)?.[id]?.owner;
            if (typeof owner === 'string' && owner.startsWith('char:') && !live.avatars.has(owner.slice(5))) return 'unsure';
            return 'gone';
        }
        const stale = /^stale:(.*):(no-id|[^:]+)(?::\d+)?$/.exec(k);
        if (stale) return live.names.has(stale[1]) || (stale[2] !== 'no-id' && live.ids.has(stale[2])) ? 'keep' : 'gone';
        if (k.startsWith('chat:')) return live.names.has(k.slice(5)) ? 'keep' : 'gone';
        return 'unsure';
    }

    // About how much of settings.json a record takes (SillyTavern saves it indented).
    const savedSize = record => { const text = JSON.stringify(record ?? null, null, 4); return text.length + text.split('\n').length * 16; };

    async function scanDeletedChats() {
        deletedChatsScan = { status: 'scanning', at: Date.now() };
        try {
            const live = await existingChats();
            const gone = [];
            let keptUnsure = 0;
            for (const store of cleanableStores()) {
                for (const [key, record] of Object.entries(store.chats)) {
                    const verdict = deletedChatVerdict(key, live);
                    if (verdict === 'gone') gone.push({ owner: store.owner, label: store.label, key, size: savedSize(record) });
                    else if (verdict === 'unsure') keptUnsure++;
                }
            }
            deletedChatsScan = { status: 'done', at: Date.now(), gone, keptUnsure, live: { ids: live.ids.size, names: live.names.size } };
        } catch (error) {
            console.warn('[Neon Core] The check for data from deleted chats could not read SillyTavern\'s chat list; nothing was changed.', error);
            deletedChatsScan = { status: 'failed', at: Date.now(), error: String(error?.message ?? error) };
        }
        return deletedChatsScan;
    }

    // The records the last check found, still there, by store.
    function deletedChatRecords() {
        if (deletedChatsScan?.status !== 'done') return [];
        const stores = new Map(cleanableStores().map(s => [s.owner, s]));
        return deletedChatsScan.gone.filter(g => stores.get(g.owner)?.chats?.[g.key] !== undefined).map(g => ({ ...g, store: stores.get(g.owner) }));
    }

    function downloadDeletedChats() {
        const items = deletedChatRecords();
        if (!items.length) return false;
        const records = {};
        for (const item of items) (records[item.owner] ||= {})[item.key] = clone(item.store.chats[item.key]);
        const file = { neonDeletedChats: 1, savedAt: new Date().toISOString(), core: VERSION, note: 'Neon data for chats that no longer exist in SillyTavern, saved before it was removed.', labels: Object.fromEntries(items.map(i => [`${i.owner}|${i.key}`, recordLabel(i.key)])), records };
        const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `neon-deleted-chats-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        return true;
    }

    // Removes what the last check found (download first). The open chat's records are never removed.
    function removeDeletedChats() {
        const items = deletedChatRecords();
        if (!items.length) return { removed: 0 };
        if (!downloadDeletedChats()) return { removed: 0, error: 'the file could not be made' };
        const openKeys = new Set();
        try { const info = publicChatInfo(); if (info?.key) openKeys.add(info.key); } catch { /* no open chat */ }
        let removed = 0, size = 0;
        for (const item of items) {
            if (openKeys.has(item.key)) continue;
            delete item.store.chats[item.key];
            removed++;
            size += item.size;
        }
        save();
        deletedChatsScan = null;
        return { removed, size };
    }

    function deletedChatsHtml() {
        const scan = deletedChatsScan;
        const intro = '<p>Neon keeps data for every chat you\'ve used it in. When you delete a chat in SillyTavern, its Neon data stays here. Check finds it and shows what it would remove first.</p>';
        if (!scan) return intro + '<div class="neon-core-settings-actions"><button type="button" class="menu_button" data-neon-core-action="scan-deleted">Check for data from deleted chats</button></div>';
        if (scan.status === 'scanning') return intro + '<p><i>Reading your chats in SillyTavern…</i></p>';
        if (scan.status === 'failed') return intro + `<p>Neon couldn't read SillyTavern's list of chats, so nothing was changed (${escapeHtml(scan.error)}).</p><div class="neon-core-settings-actions"><button type="button" class="menu_button" data-neon-core-action="scan-deleted">Check again</button></div>`;
        const items = deletedChatRecords();
        if (!items.length) return intro + `<p>No Neon data for deleted chats.${scan.keptUnsure ? ` ${scan.keptUnsure} record${scan.keptUnsure === 1 ? '' : 's'} Neon can't be sure about ${scan.keptUnsure === 1 ? 'is' : 'are'} kept.` : ''}</p><div class="neon-core-settings-actions"><button type="button" class="menu_button" data-neon-core-action="scan-deleted">Check again</button></div>`;
        // One line per deleted chat, with what each extension keeps for it.
        const byChat = new Map();
        for (const item of items) {
            const id = item.key.startsWith(ID_PREFIX) ? item.key.slice(ID_PREFIX.length).split('|')[0] : item.key;
            if (!byChat.has(id)) byChat.set(id, { label: recordLabel(item.key), parts: [], size: 0 });
            const chat = byChat.get(id);
            chat.parts.push(`${item.label} ${formatSize(item.size)}`);
            chat.size += item.size;
        }
        const chats = [...byChat.values()].sort((a, b) => b.size - a.size);
        const total = chats.reduce((n, x) => n + x.size, 0);
        return intro + `<p><b>${chats.length} deleted chat${chats.length === 1 ? '' : 's'}</b> still ${chats.length === 1 ? 'has' : 'have'} Neon data, about <b>${formatSize(total)}</b> of your settings.${scan.keptUnsure ? ` ${scan.keptUnsure} record${scan.keptUnsure === 1 ? '' : 's'} Neon can't be sure about ${scan.keptUnsure === 1 ? 'is' : 'are'} kept.` : ''}</p>`
            + `<details class="neon-core-older"><summary>Show the ${chats.length} chat${chats.length === 1 ? '' : 's'}</summary><ul class="neon-core-backups">${chats.map(x => `<li><span>${escapeHtml(x.label)}<br><small>${escapeHtml(x.parts.join(' · '))}</small></span></li>`).join('')}</ul></details>`
            + '<div class="neon-core-settings-actions"><button type="button" class="menu_button" data-neon-core-action="remove-deleted">Download and remove</button><button type="button" class="menu_button" data-neon-core-action="download-deleted">Download only</button><button type="button" class="menu_button" data-neon-core-action="cancel-deleted">Cancel</button></div>';
    }

    // ---------------------------------------------------------------------------------------
    // B2 (0.5.8, decided 2026-11-28): smaller backups, and only the newest few kept.
    // - A backup's data is saved as one line of text (dataText): SillyTavern writes settings.json
    //   indented, which costs nested data about three times its size; a string isn't indented.
    //   backupData(b) reads it (a fresh copy each time). Older backups (data) are converted once,
    //   only when the line reads back exactly the same; otherwise they stay as they are.
    // - Per chat and extension, the newest BACKUPS_KEPT of each kind stay ("Saved before an update"
    //   per update, "Undo: same person" (a group counts once, removed whole), "Undo restore"). Older
    //   ones are offered for removal in the drawer, after asking; never a backup for an update that
    //   is paused in that chat, the newest "Undo: same person" of a combination still in effect, or
    //   a backup with no chat. A reminder toast, once per page load, above 1 MB of older backups.
    const BACKUPS_KEPT = 3;
    const OLDER_REMINDER_SIZE = 1048576;

    function backupData(b) {
        if (!isPlainObject(b)) return undefined;
        if (typeof b.dataText === 'string') {
            try { return JSON.parse(b.dataText); } catch { return undefined; }
        }
        return clone(b.data ?? null);
    }
    const backupText = b => (typeof b?.dataText === 'string' ? b.dataText : JSON.stringify(b?.data ?? null));

    // Older backups (nested data) become one line, once, each after a check.
    function compactBackups() {
        const store = backupStore(false);
        if (!store) return { converted: 0, kept: 0 };
        let converted = 0, kept = 0;
        for (const b of Object.values(store)) {
            if (!isPlainObject(b) || typeof b.dataText === 'string' || !('data' in b)) continue;
            let ok = false, text = null;
            try {
                // Read back and compared with a second, independent reading of the original.
                text = JSON.stringify(b.data ?? null);
                ok = typeof text === 'string' && JSON.stringify(JSON.parse(text)) === JSON.stringify(b.data ?? null);
            } catch { ok = false; }
            if (!ok) { kept++; continue; }
            b.dataText = text;
            delete b.data;
            converted++;
        }
        if (converted) save();
        return { converted, kept };
    }

    const backupKind = b => (isUndoEntry(b) ? 'restore' : b.step === 'same-person' || b.step === DELETED_PERSON ? b.step : `update:${b.step}`);
    const kindLabel = kind => (kind === 'restore' ? 'Undo restore' : kind === 'same-person' ? 'Undo: same person' : kind === DELETED_PERSON ? 'Undo: delete' : `Saved before an update (${kind.slice(7).toUpperCase()})`);

    // The backups beyond the newest few of each kind: [{ lead, members, size, kind }].
    function olderBackups() {
        const store = backupStore(false) ?? {};
        const all = Object.values(store).filter(isPlainObject);
        const leads = all.filter(b => !b.group || b.groupLead);
        const held = listHeld();
        const people = peopleStore(false)?.chats || {};
        // The newest "Undo: same person" of each combination still in effect.
        const sameKeep = new Set();
        const newestFor = new Map();
        for (const b of leads.filter(x => x.step === 'same-person' && x.combined?.fromId)) {
            const id = `${b.key}|${b.combined.fromId}`;
            if (!newestFor.has(id) || (newestFor.get(id).at || 0) < (b.at || 0)) newestFor.set(id, b);
        }
        for (const [id, b] of newestFor) if (people[b.key]?.people?.[b.combined.fromId]?.mergedInto) sameKeep.add(b.id);
        const groups = new Map();
        for (const b of leads) {
            if (!b.key) continue; // a backup with no chat is always kept
            if (b.imported) continue; // B3: imported backups have their own Remove
            const id = `${b.owner}|${b.key}|${backupKind(b)}`;
            if (!groups.has(id)) groups.set(id, []);
            groups.get(id).push(b);
        }
        const out = [];
        for (const list of groups.values()) {
            list.sort((a, b) => (b.at || 0) - (a.at || 0) || String(b.id).localeCompare(String(a.id)));
            for (const b of list.slice(BACKUPS_KEPT)) {
                if (sameKeep.has(b.id)) continue;
                if (held.some(h => h.owner === b.owner && (h.key ?? null) === (b.key ?? null) && (h.backupId === b.id || h.step === b.step))) continue;
                const members = b.group ? all.filter(x => x.group === b.group) : [b];
                out.push({ lead: b, members, kind: backupKind(b), size: members.reduce((n, x) => n + (x.size || 0), 0) });
            }
        }
        return out.sort((a, b) => (a.lead.at || 0) - (b.lead.at || 0));
    }

    // The exported form of backups (their data as ordinary JSON), for a downloaded file.
    function exportBackups(list) {
        return Object.fromEntries(list.map(b => {
            const { dataText, data, ...meta } = b;
            return [b.id, { ...meta, data: backupData(b) }];
        }));
    }

    function downloadFile(name, value) {
        const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${name}-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        return true;
    }

    // Removes the older backups (after a download of exactly those, when asked).
    function removeOlderBackups({ download = false } = {}) {
        const items = olderBackups();
        if (!items.length) return { removed: 0, size: 0 };
        if (download && !downloadFile('neon-older-backups', exportBackups(items.flatMap(i => i.members)))) return { removed: 0, error: 'the file could not be made' };
        const store = backupStore(false);
        let removed = 0, size = 0;
        for (const item of items) {
            for (const b of item.members) if (store?.[b.id]) { delete store[b.id]; }
            removed++;
            size += item.size;
        }
        save();
        refreshDrawerSoon();
        return { removed, size };
    }

    let olderOffered = false; // the drawer shows the list and its buttons
    function olderBackupsHtml() {
        const items = olderBackups();
        if (!items.length) return '';
        const size = items.reduce((n, i) => n + i.size, 0);
        const head = `<p class="neon-core-older-note">${items.length} older backup${items.length === 1 ? '' : 's'} (${formatSize(size)}) ${items.length === 1 ? 'is' : 'are'} beyond the newest ${BACKUPS_KEPT} of each kind.</p>`;
        if (!olderOffered) return head + '<div class="neon-core-settings-actions"><button type="button" class="menu_button" data-neon-core-action="offer-older">Remove older backups…</button></div>';
        const byChat = new Map();
        for (const i of items) {
            const id = `${i.lead.owner}|${i.lead.key}`;
            if (!byChat.has(id)) byChat.set(id, { label: `${chatLabel(i.lead.key)} · ${ownerLabel(i.lead.owner)}`, parts: new Map() });
            const parts = byChat.get(id).parts;
            parts.set(i.kind, (parts.get(i.kind) || 0) + 1);
        }
        return head + '<p>These go; the newest ' + BACKUPS_KEPT + ' of each kind stay, and so do backups for a paused update and the Undo of every combination still in effect. Your current Neon data isn\'t affected.</p>'
            + `<ul class="neon-core-backups">${[...byChat.values()].map(c => `<li><span>${escapeHtml(c.label)}<br><small>${escapeHtml([...c.parts].map(([k, n]) => `${n} × ${kindLabel(k)}`).join(' · '))}</small></span></li>`).join('')}</ul>`
            + '<div class="neon-core-settings-actions"><button type="button" class="menu_button" data-neon-core-action="remove-older-download">Download and remove</button><button type="button" class="menu_button" data-neon-core-action="remove-older">Remove</button><button type="button" class="menu_button" data-neon-core-action="cancel-older">Cancel</button></div>';
    }

    // Once per page load: a reminder when older backups take more than 1 MB.
    let olderReminded = false;
    function remindOlderBackups() {
        if (olderReminded) return;
        let size = 0;
        try { size = olderBackups().reduce((n, i) => n + i.size, 0); } catch { size = 0; }
        if (size <= OLDER_REMINDER_SIZE) return;
        olderReminded = true;
        globalThis.toastr?.info?.(`Older backups take ${formatSize(size)}. Extensions → Neon Backups → Remove older backups… (you're asked first).`, 'Neon Core');
    }

    // ---------------------------------------------------------------------------------------
    // B3 (0.5.9, decided 2026-11-28): Import a downloaded backup. A file from Backups' Download,
    // Download backups or Download and remove (older backups), or C2a's deleted-chats file, goes
    // back into the Backups list after a check; only Restore then changes any data.
    // - A backup is accepted only when it has its ID, extension, update, time and data, the
    //   extension is one Neon knows, and its data is still exactly the size recorded when it was
    //   saved. An "Undo: same person" group comes back only whole (its lead and Neon Core's people
    //   part). A deleted-chats file has no sizes: each record must be a chat record of a known
    //   extension; it comes back as "Data for a deleted chat" (restoring it pauses nothing).
    // - Already in Backups (same ID or same chat, kind and data): skipped. Same ID, other data: a new ID.
    // - Imported backups are marked (imported), never offered by B2's "older backups", and each has
    //   its own Remove button.
    const IMPORT_OWNERS = () => new Set([...Object.keys(OWNER_NAMES), PEOPLE_OWNER, ...chatStores.keys()]);
    const IMPORT_ASK_SIZE = 5 * 1048576;

    function parseImportFile(text, fileName = 'backup file') {
        let file;
        try { file = JSON.parse(String(text)); } catch { return { error: 'it isn\'t a JSON file' }; }
        if (!isPlainObject(file)) return { error: 'it isn\'t a Neon backup file' };
        const owners = IMPORT_OWNERS();
        const entries = [], skipped = [];
        if (file.neonDeletedChats === 1 && isPlainObject(file.records)) {
            const at = Date.parse(file.savedAt) || Date.now();
            for (const [owner, records] of Object.entries(file.records)) {
                for (const [key, record] of Object.entries(isPlainObject(records) ? records : {})) {
                    if (!owners.has(owner)) { skipped.push(`${owner}: not an extension Neon knows`); continue; }
                    if (!isPlainObject(record) || !key) { skipped.push(`${recordLabel(key)}: not a chat record`); continue; }
                    const label = isPlainObject(file.labels) ? file.labels[`${owner}|${key}`] : null;
                    entries.push({ id: `${owner}:deleted-chat:${at.toString(36)}`, owner, step: 'deleted-chat', key, at, core: file.core || null, size: JSON.stringify(record).length, noPause: true, ...(label ? { label: String(label) } : {}), data: record });
                }
            }
            if (!entries.length && !skipped.length) return { error: 'the file holds no chat data' };
            return { kind: 'deleted-chats', entries, skipped, fileName };
        }
        for (const [id, b] of Object.entries(file)) {
            if (!isPlainObject(b)) { skipped.push(`${id}: not a backup`); continue; }
            const data = typeof b.dataText === 'string' ? (() => { try { return JSON.parse(b.dataText); } catch { return undefined; } })() : b.data;
            if (typeof b.id !== 'string' || b.id !== id || typeof b.owner !== 'string' || typeof b.step !== 'string' || !Number.isFinite(b.at) || data === undefined || !Number.isFinite(b.size)) { skipped.push(`${id}: not a Neon backup`); continue; }
            if (!owners.has(b.owner)) { skipped.push(`${id}: ${b.owner} isn't an extension Neon knows`); continue; }
            if (JSON.stringify(data ?? null).length !== b.size) { skipped.push(`${recordLabel(b.key)} · ${ownerLabel(b.owner)}: damaged or edited since it was saved`); continue; }
            const { dataText, data: _d, imported, ...meta } = b;
            entries.push({ ...meta, data });
        }
        // An "Undo: same person" group only whole: its lead, and Neon Core's people part.
        const byGroup = new Map();
        for (const e of entries) if (e.group) { if (!byGroup.has(e.group)) byGroup.set(e.group, []); byGroup.get(e.group).push(e); }
        for (const [group, members] of byGroup) {
            const whole = members.some(m => m.groupLead) && (!['same-person', DELETED_PERSON].includes(members[0].step) || members.some(m => m.owner === PEOPLE_OWNER));
            if (whole) continue;
            for (const m of members) entries.splice(entries.indexOf(m), 1);
            skipped.push(`${recordLabel(members[0].key)}: a part of a grouped backup is missing`);
        }
        if (!entries.length && !skipped.length) return { error: 'it isn\'t a Neon backup file' };
        return { kind: 'backups', entries, skipped, fileName };
    }

    const importTitle = e => (e.step === 'deleted-chat' ? 'Data for a deleted chat' : backupTitle(e).replace(/ · [^·]*$/, ''));

    // Adds a parsed file's backups (only adds; nothing is restored).
    function addImported(parsed) {
        const store = backupStore(true);
        const now = Date.now();
        const added = [], already = [];
        // Groups get a new group ID when any part's ID is taken by other data.
        const regroup = new Map();
        for (const e of parsed.entries) {
            const text = JSON.stringify(e.data ?? null);
            const same = Object.values(store).find(b => isPlainObject(b) && ((b.id === e.id) || (b.owner === e.owner && (b.key ?? null) === (e.key ?? null) && b.step === e.step && b.at === e.at)) && backupText(b) === text);
            if (same) { already.push(e); continue; }
            if (e.group && store[e.id] && !regroup.has(e.group)) regroup.set(e.group, `${e.group}:imported:${now.toString(36)}`);
        }
        for (const e of parsed.entries) {
            if (already.includes(e)) continue;
            const text = JSON.stringify(e.data ?? null);
            let id = e.id;
            for (let n = 2; store[id]; n++) id = `${e.id}:imported${n > 2 ? `:${n}` : ''}`;
            const { data, ...meta } = e;
            store[id] = { ...meta, id, ...(e.group ? { group: regroup.get(e.group) || e.group } : {}), size: text.length, imported: { at: now, file: String(parsed.fileName || 'backup file').slice(0, 120) }, dataText: text };
            added.push(store[id]);
        }
        if (added.length) { save(); refreshDrawerSoon(); }
        return { added, already };
    }

    // The question before importing, then the import. { status: 'imported' | 'cancelled' | 'failed' }.
    function importBackupText(text, fileName = 'backup file') {
        const parsed = parseImportFile(text, fileName);
        if (parsed.error) { globalThis.toastr?.error?.(`Nothing was imported: ${parsed.error}.`, 'Neon Core'); return { status: 'failed', error: parsed.error }; }
        const store = backupStore(false) ?? {};
        const fresh = parsed.entries.filter(e => !Object.values(store).some(b => isPlainObject(b) && (b.id === e.id || (b.owner === e.owner && (b.key ?? null) === (e.key ?? null) && b.step === e.step && b.at === e.at)) && backupText(b) === JSON.stringify(e.data ?? null)));
        const leads = fresh.filter(e => !e.group || e.groupLead);
        const lines = leads.slice(0, 15).map(e => `• ${e.label && e.step === 'deleted-chat' ? e.label : chatLabel(e.key)} · ${ownerLabel(e.owner)} · ${importTitle(e)} · ${formatTime(e.at)}`);
        if (leads.length > 15) lines.push(`• and ${leads.length - 15} more`);
        const notes = [...parsed.skipped];
        const dupes = parsed.entries.length - fresh.length;
        if (dupes) notes.push(`${dupes} already in Backups`);
        if (!leads.length) {
            globalThis.toastr?.info?.(`Nothing to import from ${fileName}${notes.length ? `: ${notes.slice(0, 3).join('; ')}` : ''}.`, 'Neon Core');
            return { status: 'failed', error: 'nothing to import', skipped: notes };
        }
        const size = fresh.reduce((n, e) => n + JSON.stringify(e.data ?? null).length, 0);
        const q = [`Import ${leads.length} backup${leads.length === 1 ? '' : 's'} from ${fileName}?`, lines.join('\n'),
            ...(notes.length ? [`Skipped: ${notes.slice(0, 6).join('; ')}${notes.length > 6 ? '; …' : ''}.`] : []),
            'They\'re added to Backups. Nothing is restored until you choose Restore there.'].join('\n\n');
        if (!globalThis.confirm?.(q)) return { status: 'cancelled' };
        if (size > IMPORT_ASK_SIZE && !globalThis.confirm?.(`This adds about ${formatSize(size)} to your settings. Import anyway?`)) return { status: 'cancelled' };
        const { added } = addImported({ ...parsed, entries: fresh });
        const n = added.filter(b => !b.group || b.groupLead).length;
        globalThis.toastr?.success?.(`Imported ${n} backup${n === 1 ? '' : 's'}${notes.length ? ` (skipped: ${notes.slice(0, 2).join('; ')})` : ''}. Restore is in Extensions → Neon Backups.`, 'Neon Core');
        return { status: 'imported', added: n, skipped: notes };
    }

    // The file picker (a hidden file input), then importBackupText.
    function pickBackupFile() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.style.display = 'none';
        input.addEventListener('change', () => {
            const file = input.files?.[0];
            input.remove?.();
            if (!file) return;
            const done = text => { importBackupText(text, file.name); renderMigrationSettings(); };
            if (typeof file.text === 'function') file.text().then(done, () => globalThis.toastr?.error?.('Nothing was imported: the file could not be read.', 'Neon Core'));
            else { const reader = new FileReader(); reader.onload = () => done(reader.result); reader.onerror = () => globalThis.toastr?.error?.('Nothing was imported: the file could not be read.', 'Neon Core'); reader.readAsText(file); }
        });
        document.body.appendChild(input);
        input.click();
    }

    // The Remove of an imported backup, or of a deleted person's copy (the whole group for a grouped one).
    function removeImported(id) {
        const store = backupStore(false);
        const b = store?.[id];
        if (!b?.imported && b?.step !== DELETED_PERSON) return 0;
        const members = b.group ? Object.values(store).filter(x => isPlainObject(x) && x.group === b.group) : [b];
        for (const m of members) delete store[m.id];
        save();
        refreshDrawerSoon();
        return members.length;
    }

    const SETTINGS_ID = 'neon-core-settings';

    function renderMigrationSettings() {
        const content = document.querySelector?.(`#${SETTINGS_ID} .inline-drawer-content`);
        if (content) content.innerHTML = buildMigrationSettingsHtml();
    }

    // 0.5.4: the list marks the open chat, so it is drawn again when the chat changes while the drawer
    // is open (it was drawn once at start-up, before SillyTavern opened the chat). A closed drawer is
    // drawn when it is opened.
    function refreshOpenMigrationSettings() {
        const icon = document.querySelector?.(`#${SETTINGS_ID} .inline-drawer-icon`);
        if (!icon?.classList?.contains?.('up')) return;
        try { renderMigrationSettings(); } catch (error) { console.warn('[Neon Core] The settings drawer could not be redrawn', error); }
    }

    // M2 fix: a backup saved, removed or restored while the drawer is open shows straight away
    // (e.g. "Undo: same person" after combining in Digital). Once per turn of the event loop.
    let drawerRefreshPending = false;
    function refreshDrawerSoon() {
        if (drawerRefreshPending || typeof setTimeout !== 'function') return;
        drawerRefreshPending = true;
        setTimeout(() => { drawerRefreshPending = false; refreshOpenMigrationSettings(); }, 0);
    }

    function onMigrationSettingsClick(event) {
        const button = event.target?.closest?.('[data-neon-core-action]');
        if (!button) {
            if (event.target?.closest?.('.inline-drawer-toggle')) renderMigrationSettings();
            return;
        }
        if (button.disabled || button.classList?.contains?.('disabled')) return;
        const action = button.dataset.neonCoreAction;
        if (action === 'download-backups') downloadBackups();
        else if (action === 'download-backup') downloadBackups(button.dataset.id);
        else if (action === 'restore-backup') {
            const backup = backupStore(false)?.[button.dataset.id];
            if (!backup) return renderMigrationSettings();
            if (!globalThis.confirm?.(restoreQuestion(backup))) return;
            const what = `${ownerLabel(backup.owner)}'s data for "${chatLabel(backup.key)}"`;
            const result = restoreBackup(backup.id);
            if (result.status === 'restored') globalThis.toastr?.success?.(`Restored ${what}.`, 'Neon Core');
            else globalThis.toastr?.error?.(`Nothing was restored: ${result.error}.`, 'Neon Core');
        } else if (action === 'run-again') {
            const { owner, key, step } = button.dataset;
            if (!globalThis.confirm?.(`Run the ${String(step).toUpperCase()} update again for ${ownerLabel(owner)}'s data for "${chatLabel(key || null)}"? It runs the next time that chat's data is read.`)) return;
            releaseHeld(owner, key || null, step);
        } else if (action === 'remove-backups') {
            if (!globalThis.confirm?.('Remove all Neon migration backups? Your current Neon data is not affected. Download them first if you want to keep a copy.')) return;
            removeAllBackups();
        } else if (action === 'import-backup') {
            pickBackupFile();
            return;
        } else if (action === 'remove-imported') {
            const b = backupStore(false)?.[button.dataset.id];
            if (!b?.imported) return renderMigrationSettings();
            if (!globalThis.confirm?.(`Remove this imported backup? ${backupTitle(b)} for "${chatLabel(b.key)}" (${ownerLabel(b.owner)}). Your current Neon data isn't affected, and you can import the file again.`)) return;
            removeImported(b.id);
        } else if (action === 'remove-person-copy') {
            const b = backupStore(false)?.[button.dataset.id];
            if (b?.step !== DELETED_PERSON) return renderMigrationSettings();
            if (!globalThis.confirm?.(`Remove the copy of ${b.label || 'this person'} for "${chatLabel(b.key)}"? They can't be brought back after that. Your current Neon data isn't affected.`)) return;
            removeImported(b.id);
        } else if (action === 'offer-older') {
            olderOffered = true;
        } else if (action === 'cancel-older') {
            olderOffered = false;
        } else if (action === 'remove-older' || action === 'remove-older-download') {
            const items = olderBackups();
            const size = items.reduce((n, i) => n + i.size, 0);
            const download = action === 'remove-older-download';
            if (!items.length) { olderOffered = false; return renderMigrationSettings(); }
            if (!globalThis.confirm?.(`Remove ${items.length} older backup${items.length === 1 ? '' : 's'} (about ${formatSize(size)})?\n\nThe newest ${BACKUPS_KEPT} of each kind stay for every chat, and so do backups for a paused update and the Undo of every combination still in effect. ${download ? 'A file with exactly these backups is downloaded first.' : 'Download them first if you might want them back.'} Your current Neon data and your chats aren't changed.`)) return;
            const result = removeOlderBackups({ download });
            olderOffered = false;
            if (result.error) globalThis.toastr?.error?.(`Nothing was removed: ${result.error}.`, 'Neon Core');
            else globalThis.toastr?.success?.(`Removed ${result.removed} older backup${result.removed === 1 ? '' : 's'} (about ${formatSize(result.size)}).${download ? ' The file is in your downloads.' : ''}`, 'Neon Core');
        } else if (action === 'scan-deleted') {
            scanDeletedChats().then(renderMigrationSettings, renderMigrationSettings);
        } else if (action === 'download-deleted') {
            if (!downloadDeletedChats()) globalThis.toastr?.info?.('There is nothing to download.', 'Neon Core');
        } else if (action === 'cancel-deleted') {
            deletedChatsScan = null;
        } else if (action === 'remove-deleted') {
            const items = deletedChatRecords();
            const chats = new Set(items.map(i => (i.key.startsWith(ID_PREFIX) ? i.key.slice(ID_PREFIX.length).split('|')[0] : i.key))).size;
            const size = items.reduce((n, i) => n + i.size, 0);
            if (!items.length) return renderMigrationSettings();
            if (!globalThis.confirm?.(`Remove Neon's data for ${chats} chat${chats === 1 ? '' : 's'} that no longer exist in SillyTavern (about ${formatSize(size)})?\n\nA file with exactly this data is downloaded first; keep it if you might want it back. Chats that still exist, and their branches, are never touched. Your chat files aren't changed.`)) return;
            const result = removeDeletedChats();
            if (result.error) globalThis.toastr?.error?.(`Nothing was removed: ${result.error}.`, 'Neon Core');
            else globalThis.toastr?.success?.(`Removed Neon data for ${chats} deleted chat${chats === 1 ? '' : 's'} (about ${formatSize(result.size || 0)}). The file is in your downloads.`, 'Neon Core');
        } else if (action === 'delete-unmatched') {
            const { owner, key } = button.dataset;
            if (!globalThis.confirm?.(`Delete this Neon data permanently? It couldn't be matched to any chat ("${recordLabel(String(key).slice(UNMATCHED_PREFIX.length))}"). This can't be undone.`)) return;
            deleteUnmatched(owner, key);
        }
        renderMigrationSettings();
    }

    function addMigrationSettings() {
        const host = document.getElementById?.('extensions_settings2') || document.getElementById?.('extensions_settings');
        if (!host || document.getElementById?.(SETTINGS_ID)) return;
        const wrapper = document.createElement('div');
        wrapper.id = SETTINGS_ID;
        wrapper.className = 'neon-core-settings';
        wrapper.innerHTML = `<div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header"><b>Neon Backups</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
            <div class="inline-drawer-content"></div>
        </div>`;
        host.appendChild(wrapper);
        wrapper.addEventListener('click', onMigrationSettingsClick);
        renderMigrationSettings();
    }

    // ---------------------------------------------------------------------------------------
    // K1 (0.4.9): every Neon extension stores a chat's data under "id:<permanent chat ID>"
    // (SillyTavern's chat_metadata.integrity), so renaming a chat, or giving chats on different
    // characters the same name, never mixes up their data.
    // - chat.key(owner) gives the open chat's key, or null outside a real chat (home screen,
    //   temporary Assistant chat, an empty chat, a chat with no ID).
    // - Core keeps a small chat index (neonCore.chatIndex): for each chat ID its file name, owner
    //   (character or group) and former names. A rename only changes the index. A branch's parent
    //   (which SillyTavern names by file) is found through it.
    // - An ID seen for the first time is "pending": SillyTavern makes one up in memory for a chat
    //   whose file has none, and saves it only when it saves the chat. It's confirmed when seen
    //   again after a reload, or when something saves the chat. If a pending ID changes, the data
    //   follows the new one (the A6i gap).
    // - A chat file copied by hand shares its original's ID: once both files have been seen, the
    //   copy gets its own key, "id:<ID>|<owner>/<file>", starting from a copy of the data.
    // Each extension registers its own store (chat.registerStore) and Core moves only that store's
    // records, when that extension asks for a key:
    // - once, before anything reads it: every record that knows its chat ID (neonChatId, from A6i)
    //   moves to "id:<ID>"; each keeps its old key in neonK1From (the K1 step, with M0's tools);
    // - when a chat opens: an older record under its name with no ID is claimed if its
    //   fingerprints (the extension's score) match the chat 90% or more, it is the only one that
    //   does, and the chat has no data yet. Stores without fingerprints claim by name only when
    //   no other chat with that name is known. Anything ambiguous is parked under "unmatched:".
    // Records for chats that don't exist any more are left where they are.
    const K1_STEP = 'k1';
    const ID_PREFIX = 'id:';
    const OLD_KEY_PREFIX = 'chat:';
    const MATCH_SHARE = 0.9;
    const chatStores = new Map();
    const preparedStores = new Set();
    const checkedChats = new Map();
    const indexCreatedThisLoad = new Set();
    let lastIndexStamp = null;

    function chatIndex(create) {
        const root = getRoot(create);
        if (!root) return null;
        if (!isPlainObject(root.chatIndex)) {
            if (!create) return null;
            root.chatIndex = {};
        }
        return root.chatIndex;
    }

    const fileKey = (owner, file) => `${owner || '?'}/${file}`;

    // The open chat: its ID, file name and owner, or null when there is no real, non-empty chat with an ID.
    // SillyTavern empties the chat before it switches its name and metadata, so an empty chat has no key.
    function currentChatInfo() {
        const context = ctx();
        if (!context || !Array.isArray(context.chat) || !context.chat.length) return null;
        const file = String(context.getCurrentChatId?.() ?? context.chatId ?? '').trim();
        if (!file) return null;
        const metadata = context.chatMetadata || context.chat_metadata || {};
        const id = typeof metadata.integrity === 'string' ? metadata.integrity.trim() : '';
        if (!id) return null;
        const group = context.groupId;
        let owner = null;
        let ownerName = '';
        if (group !== undefined && group !== null && group !== '') {
            owner = `group:${group}`;
            ownerName = (context.groups || []).find?.(g => String(g?.id) === String(group))?.name || '';
        } else {
            const character = context.characters?.[context.characterId];
            if (character?.avatar) owner = `char:${character.avatar}`;
            ownerName = character?.name || context.name2 || '';
        }
        return { id, file, owner, ownerName };
    }

    function keyFor(info, entry) {
        const where = fileKey(info.owner, info.file);
        return entry?.copies?.[where] ? `${ID_PREFIX}${info.id}|${where}` : `${ID_PREFIX}${info.id}`;
    }

    function addFormerFile(entry, where) {
        if (!where) return;
        entry.formerFiles = Array.isArray(entry.formerFiles) ? entry.formerFiles : [];
        if (!entry.formerFiles.includes(where)) entry.formerFiles.push(where);
    }

    // Records the open chat in the index. Cheap when nothing changed since the last call.
    function touchIndex(info) {
        const where = fileKey(info.owner, info.file);
        const stamp = `${info.id}|${where}`;
        const index = chatIndex(true);
        if (!index) return null;
        if (stamp === lastIndexStamp && index[info.id]) return index[info.id];
        lastIndexStamp = stamp;
        const now = Date.now();
        let entry = index[info.id];
        if (!entry) {
            // SillyTavern made up a new ID for a chat whose ID was never saved: the data follows it.
            const replaced = Object.keys(index).find(id => id !== info.id && index[id]?.pending && index[id].file === where);
            // A confirmed chat that had this file name is gone (the name was reused).
            for (const other of Object.values(index)) {
                if (other !== index[replaced] && other?.file === where) { addFormerFile(other, where); other.file = null; }
            }
            entry = index[info.id] = { file: where, name: info.file, owner: info.owner, ownerName: info.ownerName, formerFiles: [], seen: now, pending: true };
            if (replaced) {
                entry.replaces = replaced;
                delete index[replaced];
            }
            indexCreatedThisLoad.add(info.id);
        } else {
            if (entry.pending && !indexCreatedThisLoad.has(info.id)) entry.pending = false;
            if (!entry.owner && info.owner) {
                // A record moved at start-up only knew its chat's name.
                entry.owner = info.owner;
                if (entry.name === info.file) entry.file = where;
                delete entry.seeded;
            }
            if (info.ownerName) entry.ownerName = info.ownerName;
            if (entry.file !== where && !entry.copies?.[where]) {
                if (entry.moving?.from === where) {
                    // The old file was opened again, so it still exists: the other file is a hand copy.
                    entry.copies = { ...(entry.copies || {}), [entry.file]: now };
                    entry.formerFiles = (entry.formerFiles || []).filter(f => f !== where);
                    entry.file = where;
                    entry.name = info.file;
                    delete entry.moving;
                } else {
                    // A rename (CHAT_RENAMED confirms it), or a hand copy (found if the old file opens again).
                    if (entry.file) entry.moving = { from: entry.file, at: now };
                    addFormerFile(entry, entry.file);
                    entry.file = where;
                    entry.name = info.file;
                }
            }
            entry.seen = now;
        }
        save();
        return entry;
    }

    // Something saved the chat, so its ID is now in the file.
    function confirmPendingId() {
        const info = currentChatInfo();
        const entry = info && chatIndex(false)?.[info.id];
        if (entry?.pending) {
            entry.pending = false;
            save();
        }
    }

    // SillyTavern reloads a renamed open chat (seen under its new name) before it fires
    // CHAT_RENAMED { avatarId, groupId, oldFileName, newFileName }. Renaming a chat that isn't open
    // only fires the event. Either way only the index changes; the data never moves.
    function onChatRenamedIndex(data) {
        const strip = file => String(file || '').replace(/\.jsonl$/i, '').trim();
        const oldName = strip(data?.oldFileName);
        const newName = strip(data?.newFileName);
        const index = chatIndex(false);
        if (!index || !oldName || !newName || oldName === newName) return;
        const owner = data?.groupId ? `group:${data.groupId}` : data?.avatarId ? `char:${data.avatarId}` : null;
        const from = fileKey(owner, oldName);
        let changed = false;
        const entries = Object.values(index).filter(e => isPlainObject(e));
        const open = entries.filter(e => e.moving?.from === from);
        for (const entry of open) { delete entry.moving; changed = true; }
        if (!open.length) {
            const exact = entries.filter(e => e.file === from);
            const byName = exact.length ? exact : entries.filter(e => !e.owner && e.name === oldName);
            if (byName.length === 1) {
                const entry = byName[0];
                addFormerFile(entry, entry.file);
                entry.file = fileKey(owner || entry.owner, newName);
                entry.name = newName;
                if (owner && !entry.owner) entry.owner = owner;
                changed = true;
            }
        }
        if (changed) {
            lastIndexStamp = null;
            save();
        }
    }

    // A branch's parent: SillyTavern stores only its file name (chat_metadata.main_chat).
    function branchParent() {
        const info = currentChatInfo();
        const context = ctx();
        const metadata = context?.chatMetadata || context?.chat_metadata || {};
        const name = typeof metadata.main_chat === 'string' ? metadata.main_chat.replace(/\.jsonl$/i, '').trim() : '';
        const index = chatIndex(false);
        if (!info || !name || !index) return null;
        const where = fileKey(info.owner, name);
        const others = Object.entries(index).filter(([id, e]) => id !== info.id && isPlainObject(e));
        const one = list => (list.length === 1 ? list[0] : null);
        const copy = one(others.filter(([, e]) => e.copies?.[where]));
        if (copy) return { id: copy[0], key: `${ID_PREFIX}${copy[0]}|${where}`, name };
        const hit = one(others.filter(([, e]) => e.file === where))
            || one(others.filter(([, e]) => (e.formerFiles || []).includes(where)))
            || one(others.filter(([, e]) => !e.owner && e.name === name));
        return hit ? { id: hit[0], key: `${ID_PREFIX}${hit[0]}`, name } : null;
    }

    // The old key's chat name: "chat:<name>", or a set-aside "stale:<name>:no-id[:n]" (no ID).
    function oldRecordName(key) {
        if (key.startsWith(OLD_KEY_PREFIX)) return key.slice(OLD_KEY_PREFIX.length);
        const m = /^stale:(.*):no-id(?::\d+)?$/.exec(key);
        return m ? m[1] : null;
    }

    // A record's chat name for the drawer.
    function recordLabel(key) {
        const k = String(key || '');
        if (k.startsWith(ID_PREFIX)) {
            const entry = chatIndex(false)?.[k.slice(ID_PREFIX.length).split('|')[0]];
            return entry?.name ? `${entry.name}${entry.ownerName ? ` (${entry.ownerName})` : ''}` : `chat ID ${k.slice(ID_PREFIX.length)}`;
        }
        const stale = /^stale:(.*):(?:no-id|[^:]+)(?::\d+)?$/.exec(k);
        if (stale) return stale[1];
        return k.replace(/^chat:/, '');
    }

    // The K1 step: records that know their chat ID move to "id:<ID>". A live record wins an ID it
    // shares with a set-aside one; the other is parked.
    function moveRecordsById(owner, chats, seeds) {
        const rank = key => (key.startsWith(OLD_KEY_PREFIX) ? 0 : 1);
        let moved = 0;
        for (const key of Object.keys(chats).sort((a, b) => rank(a) - rank(b))) {
            const bucket = chats[key];
            if (!isPlainObject(bucket) || key.startsWith(ID_PREFIX) || key.startsWith(UNMATCHED_PREFIX)) continue;
            const id = typeof bucket.neonChatId === 'string' ? bucket.neonChatId.trim() : '';
            if (!id) continue;
            const target = `${ID_PREFIX}${id}`;
            if (chats[target]) {
                parkUnmatched({ owner, chats, key, reason: `another record has the same chat ID (${id})` });
                continue;
            }
            bucket.neonK1From = key;
            chats[target] = bucket;
            delete chats[key];
            moved++;
            const cut = key.lastIndexOf(`:${id}`);
            seeds.push({ id, name: key.startsWith(OLD_KEY_PREFIX) ? key.slice(OLD_KEY_PREFIX.length) : key.slice('stale:'.length, cut > 0 ? cut : undefined) });
        }
        return { notes: { moved } };
    }

    // The check after the K1 step: every record is still there exactly once, unchanged apart from its key.
    function sameRecords(after, before) {
        const strip = bucket => {
            if (!isPlainObject(bucket)) return JSON.stringify(bucket);
            const { neonK1From, neonUnmatched, ...rest } = bucket;
            return JSON.stringify(rest);
        };
        const count = new Map();
        for (const b of Object.values(before || {})) count.set(strip(b), (count.get(strip(b)) || 0) + 1);
        for (const b of Object.values(after || {})) {
            const n = count.get(strip(b));
            if (!n) return 'a record changed or was added';
            count.set(strip(b), n - 1);
        }
        return [...count.values()].every(n => n === 0) ? true : 'a record went missing';
    }

    // Runs the K1 step for a store once. Returns the store, or null if it can't be used (then the
    // extension gets no key and touches nothing).
    function prepareChatStore(reg) {
        let store = null;
        try { store = reg.getStore(); } catch { store = null; }
        if (!isPlainObject(store)) return null;
        if (!isPlainObject(store.chats)) store.chats = {};
        if (preparedStores.has(reg.owner) && isMigrationDone(store, K1_STEP)) return store;
        if (!isMigrationDone(store, K1_STEP)) {
            const seeds = [];
            const result = runMigrationSync({
                owner: reg.owner, step: K1_STEP, target: store,
                apply: draft => moveRecordsById(reg.owner, draft.chats || {}, seeds),
                verify: (draft, original) => sameRecords(draft.chats, original.chats)
            });
            if (result.status !== 'applied') return null;
            const index = seeds.length ? chatIndex(true) : null;
            for (const { id, name } of seeds) {
                if (index && !index[id]) index[id] = { file: fileKey(null, name), name, owner: null, ownerName: '', formerFiles: [], seen: null, pending: false, seeded: true };
            }
            if (seeds.length) save();
            console.info(`[Neon Core] K1: ${reg.label} moved ${seeds.length} chat record${seeds.length === 1 ? '' : 's'} to their permanent chat ID.`);
        }
        preparedStores.add(reg.owner);
        return store;
    }

    // Older records for the open chat (once per chat per page load).
    function matchOldRecords(reg, chats, info, key, entry) {
        const messages = ctx()?.chat || [];
        const score = bucket => {
            if (!reg.score) return null;
            try {
                const s = reg.score(bucket, messages);
                return typeof s === 'number' && Number.isFinite(s) ? s : null;
            } catch { return null; }
        };
        let changed = false;
        const move = from => {
            chats[key] = chats[from];
            chats[key].neonK1From = from;
            delete chats[from];
            changed = true;
            console.info(`[Neon Core] K1: ${reg.label} data for "${info.file}" found under ${from}.`);
        };
        // A hand-copied chat file starts from a copy of its original's data.
        if (!isPlainObject(chats[key]) && key.includes('|')) {
            const base = `${ID_PREFIX}${info.id}`;
            if (isPlainObject(chats[base])) {
                chats[key] = clone(chats[base]);
                chats[key].neonK1From = base;
                changed = true;
            }
        }
        // The chat's ID was never saved and SillyTavern made up a new one: the data follows.
        if (!isPlainObject(chats[key]) && entry?.replaces && isPlainObject(chats[`${ID_PREFIX}${entry.replaces}`])) {
            const from = `${ID_PREFIX}${entry.replaces}`;
            const s = score(chats[from]);
            if (s === null || s >= MATCH_SHARE) move(from);
        }
        // Records from before K1 under this chat's name. Stores with fingerprints also check records
        // moved at start-up for a chat with this name that hasn't been opened since (set-aside data).
        const index = chatIndex(false) || {};
        const named = Object.keys(chats).filter(k => oldRecordName(k) === info.file && isPlainObject(chats[k]));
        const orphans = reg.score
            ? Object.entries(index).filter(([id, e]) => id !== info.id && !e?.owner && e?.name === info.file && isPlainObject(chats[`${ID_PREFIX}${id}`])).map(([id]) => `${ID_PREFIX}${id}`)
            : [];
        if (named.length || orphans.length) {
            const scored = [...named, ...orphans].map(k => ({ k, s: score(chats[k]) }));
            const matches = scored.filter(x => x.s !== null && x.s >= MATCH_SHARE);
            const byName = scored.filter(x => x.s === null && named.includes(x.k));
            const where = info.ownerName ? ` (${info.ownerName})` : '';
            const park = (k, reason) => {
                if (!named.includes(k) || !chats[k]) return;
                parkUnmatched({ owner: reg.owner, chats, key: k, reason });
                changed = true;
            };
            if (matches.length === 1 && !isPlainObject(chats[key])) move(matches[0].k);
            else if (matches.length) {
                const reason = isPlainObject(chats[key])
                    ? `matches the chat "${info.file}"${where}, which already has its own Neon data`
                    : `more than one record matches the chat "${info.file}"${where}`;
                matches.forEach(x => park(x.k, reason));
            }
            if (byName.length) {
                const otherChat = Object.entries(index).some(([id, e]) => id !== info.id && e?.name === info.file);
                if (byName.length === 1 && !isPlainObject(chats[key]) && !otherChat) move(byName[0].k);
                else {
                    const reason = isPlainObject(chats[key])
                        ? `has the name of the chat "${info.file}"${where}, which already has its own Neon data`
                        : `more than one chat is called "${info.file}"`;
                    byName.forEach(x => park(x.k, reason));
                }
            }
        }
        if (changed) ctx()?.saveSettingsDebounced?.();
    }

    // The open chat's key. With an owner (a registered store), that store's records are made ready
    // first; if they can't be, there is no key (the extension then touches nothing).
    function chatKey(owner = null) {
        const info = currentChatInfo();
        if (!info) return null;
        const entry = touchIndex(info);
        const key = keyFor(info, entry);
        if (!owner) return key;
        const reg = chatStores.get(owner);
        if (!reg) return key;
        const store = prepareChatStore(reg);
        if (!store) return null;
        let checked = checkedChats.get(owner);
        if (!checked) checkedChats.set(owner, checked = new Set());
        if (!checked.has(key)) {
            checked.add(key);
            try { matchOldRecords(reg, store.chats, info, key, entry); }
            catch (error) { console.warn(`[Neon Core] K1: ${reg.label} records for "${info.file}" could not be checked; nothing was moved.`, error); }
        }
        return key;
    }

    // registerStore(owner, { label, getStore, score? }): getStore() returns the extension's settings
    // object holding { chats }. score(record, messages) returns the share (0 to 1) of the record's
    // fingerprints that match the open chat's messages, or null if it has none. onRestore(key) is
    // called after a backup of that store was restored (M1), so the extension can redraw.
    // 0.5.4, both optional, for the drawer: describe(record) returns { count, one, many } (what a
    // chat's data holds, e.g. 120 texts); restoreLoss(backupRecord, currentRecord) returns
    // { count, one, many, parts: [{ count, label }] }, what putting that backup back would remove that
    // can't be read from the chat again (e.g. texts made in the extension since then).
    // 0.6.10 (PL1), optional: uses(record, person) returns what the extension holds for a person, in a
    // few words each (["Phone", "12 texts"]), for the People tab. person = { ids, names }.
    // 0.6.12 (PL1), optional: forget = { plan(record, person), apply(record, person) }, for Delete
    // permanently. plan (changes nothing) returns null when the record has nothing of theirs, else
    // { lines: [what goes, in plain words], refuse?: why it can't be done now }. apply takes them out of the record.
    function registerChatStore(owner, { label, getStore, score = null, onRestore = null, describe = null, restoreLoss = null, stepLabels = null, uses = null, forget = null } = {}) {
        if (!owner || typeof getStore !== 'function') return false;
        const reg = { owner, label: label || owner, getStore, score: typeof score === 'function' ? score : null, onRestore: typeof onRestore === 'function' ? onRestore : null,
            uses: typeof uses === 'function' ? uses : null,
            forget: typeof forget?.plan === 'function' && typeof forget?.apply === 'function' ? forget : null,
            describe: typeof describe === 'function' ? describe : null, restoreLoss: typeof restoreLoss === 'function' ? restoreLoss : null,
            // 0.5.10: each update step in plain words, for the drawer ("Saved before an update (…)").
            stepLabels: isPlainObject(stepLabels) ? { ...stepLabels } : null };
        chatStores.set(owner, reg);
        registerMigrationStore(owner, { label: reg.label, getChats: () => getStore()?.chats });
        return true;
    }

    function publicChatInfo() {
        const info = currentChatInfo();
        if (!info) return null;
        const entry = touchIndex(info);
        return { key: keyFor(info, entry), id: info.id, file: info.file, owner: info.owner, ownerName: info.ownerName, pending: !!entry?.pending };
    }

    const chat = Object.freeze({
        version: 1,
        key: chatKey,
        info: publicChatInfo,
        parent: branchParent,
        registerStore: registerChatStore,
        index: () => clone(chatIndex(false) ?? {})
    });

    function bindChatIndexEvents() {
        const context = ctx();
        const es = context?.eventSource;
        const et = context?.eventTypes || context?.event_types || {};
        if (!es?.on) return;
        if (et.CHAT_RENAMED) es.on(et.CHAT_RENAMED, onChatRenamedIndex);
        // B2: the once-per-load reminder about older backups, once SillyTavern is ready.
        if (et.APP_READY) es.on(et.APP_READY, () => setTimeout(remindOlderBackups, 0));
        // 0.5.3: a renamed card keeps its person in every chat's list of people.
        if (et.CHARACTER_RENAMED) es.on(et.CHARACTER_RENAMED, (oldAvatar, newAvatar) => { try { onCharacterRenamed(oldAvatar, newAvatar); } catch (error) { console.warn('[Neon Core] A renamed card could not be followed', error); } });
        for (const type of ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_EDITED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED']) {
            if (et[type]) es.on(et[type], confirmPendingId);
        }
        for (const type of ['CHAT_CHANGED', 'CHAT_LOADED']) {
            if (et[type]) es.on(et[type], () => setTimeout(refreshOpenMigrationSettings, 0));
        }
    }

    try { bindChatIndexEvents(); }
    catch (error) { console.warn('[Neon Core] The chat index could not listen for renames', error); }

    // ---------------------------------------------------------------------------------------
    // L6 (0.5.0): one list of people per chat, so "Hana" is the same person in every Neon
    // extension. Each extension keeps its own data about a person under that person's ID and never
    // keeps a competing list. Stored in Core's own reserved storage under the chat's K1 key
    // (neonCore.modules.people.chats[key]); registered like an extension's store, so a hand copy or
    // a replaced pending ID follows K1's rules, and a backup of it can be restored (M1). A branch
    // starts with a copy of its parent's list.
    // - A person: { id, name, names, origin ('rp' | 'user' | 'card' | 'persona'), link?: { type:
    //   'card' | 'persona', avatar }, persona?: { wrote }, mergedInto? }. An ID never changes.
    // - Matching is strict (A11's rules): two different full names never match; a name is compared
    //   only with each person's own names, never through a chain of short names; a bare first or
    //   last name matches only when exactly one person has it, otherwise the answer is "ambiguous".
    //   Pronouns are never names. find() never creates anyone and never guesses.
    // - Each list starts with the selected persona, the 1:1 chat's character card and, in a group
    //   chat, every member's card (two cards with one name stay two people: their avatars differ).
    //   Members added to a group later, and a persona selected later, are added when the list is next read.
    // - Your personas: any of your SillyTavern personas that has written a message in this chat
    //   counts as yours (persona.wrote), as does the selected persona (isUserPersona).
    // The list is made the first time an extension reads it for a chat, never on the home screen.
    const PEOPLE_MODULE = 'people';
    const PEOPLE_OWNER = 'neon_core_people';
    const PEOPLE_EVENT = 'neon-core-people-changed';
    const PRONOUNS = new Set(['i', 'me', 'my', 'myself', 'you', 'your', 'yourself', 'user', 'persona', 'char', 'he', 'him', 'she', 'her', 'they', 'them', 'we', 'us']);
    const peopleScan = new Map();

    const nameKey = name => String(name ?? '').normalize('NFKC')
        .replace(/[\p{Extended_Pictographic}‍️]/gu, ' ')
        .replace(/[^\p{L}\p{N}'\- ]+/gu, ' ')
        .toLowerCase().split(/\s+/).map(t => t.replace(/^['-]+|['-]+$/g, '')).filter(Boolean).join(' ');
    const nameTokens = name => (nameKey(name) ? nameKey(name).split(' ') : []);
    // An ID's readable part: accents become plain letters (Dvořák → dvorak), letters that don't split
    // into a letter and an accent are spelled out (ł → l, ß → ss), and other scripts keep their letters
    // as written (Ольга → ольга). IDs live only in settings, never in a file name, folder or URL.
    const PLAIN_LETTERS = { 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'ħ': 'h', 'ı': 'i', 'ŀ': 'l', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'þ': 'th' };
    const personSlug = name => nameKey(name).normalize('NFKD').replace(/\p{M}+/gu, '').normalize('NFC')
        .replace(/[łøđðħıŀßæœþ]/g, c => PLAIN_LETTERS[c])
        .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'person';
    const allNames = person => [person.name, ...(Array.isArray(person.names) ? person.names : [])].filter(Boolean);
    const sameLink = (a, b) => !!a && !!b && a.type === b.type && a.avatar === b.avatar;

    function peopleStore(create) {
        const bucket = moduleBucket(PEOPLE_MODULE, create);
        return bucket && isPlainObject(bucket.chats) ? bucket : null;
    }

    function notifyPeople(key) {
        try { globalThis.dispatchEvent?.(new CustomEvent(PEOPLE_EVENT, { detail: { key } })); } catch { /* no listeners */ }
    }

    // An ID is never reused: not a live ID, and not anyone's former ID (A1).
    const idTaken = (list, id) => !!list.people[id] || Object.values(list.people).some(p => Array.isArray(p?.formerIds) && p.formerIds.includes(id));

    function newPerson(list, name, origin, link, { unconfirmed = false } = {}) {
        const base = `char:${personSlug(name)}`;
        let id = base;
        for (let n = 2; idTaken(list, id); n++) id = `${base}-${n}`;
        const now = Date.now();
        list.people[id] = { id, name: String(name).trim(), names: [], origin, ...(link ? { link: { type: link.type, avatar: link.avatar } } : {}), ...(unconfirmed ? { unconfirmed: true } : {}), addedAt: now, updatedAt: now };
        return list.people[id];
    }

    // A1 (0.5.1): a full name nobody has joins the one person known only by its first or last word
    // ("Finn" grows into "Finn Halloway", same ID). Once only: a person with a full name never grows
    // again, so "Jordan Wells" can't join someone who already grew into "Jordan Ames". Not when anyone
    // else has that word in a full name (which Jordan was it?), and never an unconfirmed person.
    function growCandidate(list, name) {
        const qt = nameTokens(name);
        if (qt.length < 2) return null;
        const ends = new Set([qt[0], qt[qt.length - 1]]);
        const live = livePeople(list).filter(p => !p.unconfirmed);
        const oneWord = live.filter(p => allNames(p).every(n => nameTokens(n).length === 1) && allNames(p).some(n => ends.has(nameTokens(n)[0])));
        if (oneWord.length !== 1) return null;
        const words = new Set(allNames(oneWord[0]).map(n => nameTokens(n)[0]));
        const shared = live.some(p => p !== oneWord[0] && allNames(p).some(n => { const t = nameTokens(n); return t.length > 1 && (words.has(t[0]) || words.has(t[t.length - 1])); }));
        return shared ? null : oneWord[0];
    }

    function addAlias(person, name) {
        const text = String(name ?? '').trim();
        if (!text || allNames(person).some(n => nameKey(n) === nameKey(text))) return false;
        person.names = [...(Array.isArray(person.names) ? person.names : []), text];
        person.updatedAt = Date.now();
        return true;
    }

    const livePeople = list => Object.values(list.people || {}).filter(p => isPlainObject(p) && !p.mergedInto);
    // A persona: added as one, or someone already in the list (e.g. a contact) whom SillyTavern's
    // persona was later linked to. Their origin stays as first added; the link decides.
    const isPersonaPerson = p => p?.origin === 'persona' || p?.link?.type === 'persona';
    // PL1 (0.6.10): someone you took out of the lists (People tab). They stay a person: names, IDs and
    // everything the extensions keep about them are unchanged, and the story finds them as before. The
    // chat's cards and your personas are always listed, also when a removed person becomes one.
    const isRemovedPerson = p => !!p?.removed && !isPersonaPerson(p) && !isChatCard(p);
    const isChatCard = p => p?.link?.type === 'card' && openChatCards().some(c => c.avatar === p.link.avatar);
    // Someone only a scene has named has no record; their name is kept instead.
    const removedNames = list => (Array.isArray(list?.removedNames) ? list.removedNames : []);

    // 0.5.5: a generational suffix (Jr., Sr., II, III, …) is optional when matching, but two different
    // suffixes never match (a Jr. is not the Sr.). It counts only after at least two other words.
    const SUFFIXES = { jr: 'jr', junior: 'jr', sr: 'sr', senior: 'sr', ii: 'ii', '2nd': 'ii', iii: 'iii', '3rd': 'iii', iv: 'iv', '4th': 'iv', v: 'v', '5th': 'v', vi: 'vi', vii: 'vii', viii: 'viii' };
    function nameParts(name) {
        const t = nameTokens(name);
        const last = SUFFIXES[t[t.length - 1]];
        return last && t.length > 2 ? { core: t.slice(0, -1), suffix: last } : { core: t, suffix: null };
    }
    // 0.5.5: "short" is a shorter form of "full": the same first and last word, its words in the same
    // order (middle names and the suffix may be left out), and no other suffix. Two full names with a
    // different first or last word (Rory Vance, Rory Hale) never fit.
    function shortFormOf(short, full) {
        const a = nameParts(short), b = nameParts(full);
        if (a.core.length < 2 || a.core.length > b.core.length) return false;
        if (a.suffix && b.suffix && a.suffix !== b.suffix) return false;
        if (a.core[0] !== b.core[0] || a.core[a.core.length - 1] !== b.core[b.core.length - 1]) return false;
        let j = 0;
        for (const word of b.core) if (word === a.core[j]) j++;
        // The same words with the same suffix written another way (3rd, III) is the same name.
        return j === a.core.length;
    }

    function findIn(list, name) {
        const q = nameKey(name);
        if (!q) return { status: 'none', reason: 'empty' };
        if (PRONOUNS.has(q)) return { status: 'none', reason: 'not a name' };
        const qt = q.split(' ');
        const live = livePeople(list);
        const exact = live.filter(p => allNames(p).some(n => nameKey(n) === q));
        let hits = exact;
        let match = 'exact';
        if (qt.length === 1) {
            // A bare name: also everyone whose full name starts or ends with it (a suffix doesn't count
            // as the last word: "Calder" finds Wes Calder III).
            hits = live.filter(p => allNames(p).some(n => {
                const t = nameTokens(n);
                const core = nameParts(n).core;
                return t.join(' ') === q || (t.length > 1 && (t[0] === q || t[t.length - 1] === q || core[core.length - 1] === q));
            }));
            if (!exact.length || hits.length !== exact.length) match = 'partial';
        } else if (!exact.length) {
            // 0.5.5: a shorter form of exactly one person's full name finds them; several: ambiguous.
            hits = live.filter(p => allNames(p).some(n => shortFormOf(name, n) || shortFormOf(n, name) && nameParts(n).core.length === nameParts(name).core.length));
            if (hits.length) match = 'short';
        }
        if (hits.length === 1) return { status: 'found', id: hits[0].id, person: clone(hits[0]), match: exact.length ? 'exact' : match };
        if (hits.length > 1) return { status: 'ambiguous', ids: hits.map(p => p.id), people: hits.map(clone) };
        // A full name that isn't anyone's: never matched, but people known only by one of its parts are listed.
        const similar = qt.length > 1
            ? live.filter(p => allNames(p).some(n => { const t = nameTokens(n); return t.length === 1 && (t[0] === qt[0] || t[0] === qt[qt.length - 1]); })).map(p => p.id)
            : [];
        return { status: 'none', ...(similar.length ? { similar } : {}) };
    }

    function addIn(list, name, { origin = 'rp', link = null, force = false, grow = false, unconfirmed = false, formerIds = null } = {}) {
        const text = String(name ?? '').trim();
        if (!nameKey(text) || PRONOUNS.has(nameKey(text))) return { status: 'failed', error: 'not a name' };
        const validLink = link && (link.type === 'card' || link.type === 'persona') && link.avatar ? { type: link.type, avatar: String(link.avatar) } : null;
        if (validLink) {
            const same = livePeople(list).find(p => sameLink(p.link, validLink));
            if (same) {
                const changed = addAlias(same, text);
                return { status: 'existing', id: same.id, person: clone(same), changed };
            }
            // One unlinked person with exactly this name is that card or persona; otherwise a new person.
            const unlinked = livePeople(list).filter(p => !p.link && allNames(p).some(n => nameKey(n) === nameKey(text)));
            if (unlinked.length === 1) {
                unlinked[0].link = validLink;
                unlinked[0].updatedAt = Date.now();
                return { status: 'existing', id: unlinked[0].id, person: clone(unlinked[0]), changed: true };
            }
            const person = newPerson(list, text, origin, validLink);
            return { status: 'added', id: person.id, person: clone(person), changed: true };
        }
        const found = findIn(list, text);
        if (found.status === 'found' && !unconfirmed) return { status: 'existing', id: found.id, person: found.person, changed: false };
        if (found.status === 'ambiguous' && !force && !unconfirmed) return { status: 'ambiguous', ids: found.ids, changed: false };
        if (found.status === 'none' && grow && !unconfirmed) {
            const person = growCandidate(list, text);
            if (person) {
                const old = person.name;
                person.name = text;
                addAlias(person, old);
                person.updatedAt = Date.now();
                return { status: 'grown', id: person.id, person: clone(person), from: old, changed: true };
            }
        }
        const person = newPerson(list, text, origin, null, { unconfirmed });
        for (const old of Array.isArray(formerIds) ? formerIds : []) addFormer(list, person, old);
        return { status: 'added', id: person.id, person: clone(person), changed: true };
    }

    // A1: an older ID for this person (e.g. Digital's own ID from before A1) that keeps resolving to it.
    function addFormer(list, person, oldId) {
        const id = String(oldId ?? '').trim();
        if (!id || id === person.id || (Array.isArray(person.formerIds) && person.formerIds.includes(id))) return false;
        if (list.people[id] || Object.values(list.people).some(p => p !== person && Array.isArray(p?.formerIds) && p.formerIds.includes(id))) return false;
        person.formerIds = [...(Array.isArray(person.formerIds) ? person.formerIds : []), id];
        person.updatedAt = Date.now();
        return true;
    }

    function resolveIn(list, id) {
        let person = list.people?.[id];
        if (!person && id) person = Object.values(list.people || {}).find(p => Array.isArray(p?.formerIds) && p.formerIds.includes(id));
        for (let n = 0; person?.mergedInto && n < 50; n++) person = list.people[person.mergedInto];
        return isPlainObject(person) && !person.mergedInto ? person : null;
    }

    // The persona whose avatar a user message was sent with (SillyTavern adds
    // "/thumbnail?type=persona&file=<avatar>" when a persona's avatar is locked to it).
    function messagePersona(message, personas) {
        if (!message?.is_user || message.is_system || message.extra?.type === 'narrator') return null;
        const name = String(message.name ?? '').trim();
        const m = /[?&]file=([^&]+)/.exec(String(message.force_avatar || ''));
        let avatar = null;
        if (m) { try { avatar = decodeURIComponent(m[1]); } catch { avatar = m[1]; } }
        // The name the message was written under is kept too (a persona can be renamed or shortened).
        if (avatar && personas[avatar] !== undefined) return { name: String(personas[avatar] || name), avatar, written: name };
        const same = Object.keys(personas).filter(a => nameKey(personas[a]) === nameKey(name));
        if (same.length === 1) return { name: String(personas[same[0]]), avatar: same[0] };
        return name ? { name, avatar: null } : null;
    }

    const othersHave = (list, person, name) => livePeople(list).some(p => p !== person && allNames(p).some(n => nameKey(n) === nameKey(name)));

    // 0.5.3: a linked person follows a rename in SillyTavern (Persona Management, or a card's name).
    // The new name becomes their name; the old one stays as another name unless someone else in the
    // list has it (two personas told apart by the rename), and is kept in formerNames either way, so
    // an extension can tell a name it stored for them from one you typed. The ID never changes.
    function renameLinked(list, person, current) {
        const text = String(current ?? '').trim();
        if (!text || !nameKey(text) || PRONOUNS.has(nameKey(text)) || nameKey(text) === nameKey(person.name)) return false;
        const old = person.name;
        person.names = (Array.isArray(person.names) ? person.names : []).filter(n => nameKey(n) !== nameKey(text));
        person.name = text;
        if (!othersHave(list, person, old)) addAlias(person, old);
        else person.names = person.names.filter(n => nameKey(n) !== nameKey(old));
        const former = Array.isArray(person.formerNames) ? person.formerNames : [];
        if (!former.some(n => nameKey(n) === nameKey(old))) person.formerNames = [...former, old];
        person.updatedAt = Date.now();
        return true;
    }

    let cardNames = { from: null, length: -1, map: new Map() };
    function cardNameFor(characters, avatar) {
        if (cardNames.from !== characters || cardNames.length !== characters.length) {
            cardNames = { from: characters, length: characters.length, map: new Map(characters.filter(c => c?.avatar).map(c => [c.avatar, c.name])) };
        }
        return cardNames.map.get(avatar);
    }

    function syncLinkedNames(list, personas, characters) {
        let changed = false;
        for (const person of livePeople(list)) {
            const link = person.link;
            if (!link?.avatar) continue;
            const current = link.type === 'persona' ? personas[link.avatar] : link.type === 'card' ? cardNameFor(characters, link.avatar) : undefined;
            if (typeof current === 'string' && renameLinked(list, person, current)) changed = true;
        }
        return changed;
    }

    // SillyTavern renames a card's avatar file with it: every chat's person linked to the old avatar
    // follows it (else the renamed card would become a second person).
    function onCharacterRenamed(oldAvatar, newAvatar) {
        if (!oldAvatar || !newAvatar || oldAvatar === newAvatar) return;
        const store = peopleStore(false);
        if (!store) return;
        const keys = [];
        for (const [key, list] of Object.entries(store.chats || {})) {
            if (!isPlainObject(list?.people)) continue;
            let hit = false;
            for (const person of Object.values(list.people)) {
                if (person?.link?.type === 'card' && person.link.avatar === oldAvatar) { person.link = { type: 'card', avatar: String(newAvatar) }; person.updatedAt = Date.now(); hit = true; }
            }
            if (Array.isArray(list.cards) && list.cards.includes(oldAvatar)) { list.cards = list.cards.map(a => (a === oldAvatar ? String(newAvatar) : a)); hit = true; }
            if (hit) { list.updatedAt = Date.now(); keys.push(key); }
        }
        if (keys.length) { save(); keys.forEach(notifyPeople); }
    }

    function addPersona(list, persona, { wrote = false } = {}) {
        let changed = false;
        let person = null;
        if (persona.avatar) {
            const r = addIn(list, persona.name, { origin: 'persona', link: { type: 'persona', avatar: persona.avatar } });
            person = list.people[r.id];
            changed = r.changed;
        } else {
            person = livePeople(list).find(p => isPersonaPerson(p) && allNames(p).some(n => nameKey(n) === nameKey(persona.name)));
            if (!person) {
                person = newPerson(list, persona.name, 'persona', null);
                changed = true;
            }
        }
        if (!person) return false;
        // A name the message was written under, unless someone else now has it (0.5.3: a persona
        // renamed to tell it apart from another with the same name doesn't get the shared name back).
        if (persona.written && !othersHave(list, person, persona.written) && addAlias(person, persona.written)) changed = true;
        if (wrote && !person.persona?.wrote) {
            person.persona = { ...(person.persona || {}), wrote: true };
            person.updatedAt = Date.now();
            changed = true;
        }
        return changed;
    }

    // Brings the open chat's list up to date: the selected persona, the chat's cards, and every
    // persona that has written a message (new messages only, once per page load).
    // The open chat's character cards: the 1:1 card, or every member of the group.
    function openChatCards() {
        const context = ctx();
        const characters = Array.isArray(context?.characters) ? context.characters : [];
        const cards = [];
        const group = context?.groupId;
        if (group !== undefined && group !== null && group !== '') {
            const g = (context.groups || []).find?.(x => String(x?.id) === String(group));
            for (const avatar of Array.isArray(g?.members) ? g.members : []) {
                const card = characters.find(c => c?.avatar === avatar);
                if (card?.name) cards.push({ name: card.name, avatar });
            }
        } else {
            const card = characters[context?.characterId];
            if (card?.name && card.avatar) cards.push({ name: card.name, avatar: card.avatar });
        }
        return cards;
    }

    function refreshPeople(list, key) {
        const context = ctx();
        const personas = isPlainObject(context?.powerUserSettings?.personas) ? context.powerUserSettings.personas : {};
        const characters = Array.isArray(context?.characters) ? context.characters : [];
        let changed = false;
        const cards = openChatCards();
        for (const card of cards) {
            if (list.cards?.includes(card.avatar)) continue;
            addIn(list, card.name, { origin: 'card', link: { type: 'card', avatar: card.avatar } });
            list.cards = [...(list.cards || []), card.avatar];
            changed = true;
        }
        const selected = String(context?.name1 ?? '').trim();
        if (selected && list.selectedSeen !== selected) {
            const avatars = Object.keys(personas).filter(a => nameKey(personas[a]) === nameKey(selected));
            changed = addPersona(list, { name: selected, avatar: avatars.length === 1 ? avatars[0] : null }) || changed;
            list.selectedSeen = selected;
            changed = true;
        }
        const messages = Array.isArray(context?.chat) ? context.chat : [];
        const scanned = peopleScan.get(key) ?? 0;
        const from = scanned > messages.length ? 0 : scanned;
        for (let i = from; i < messages.length; i++) {
            const persona = messagePersona(messages[i], personas);
            if (persona) changed = addPersona(list, persona, { wrote: true }) || changed;
        }
        peopleScan.set(key, messages.length);
        if (syncLinkedNames(list, personas, characters)) changed = true;
        if (foldShortNames(list, key)) changed = true;
        return changed;
    }

    // 0.5.5, one-time per list (step "names1"): before 0.5.5 a shorter form of a full name ("Wes
    // Calder" for the card Wes Calder III) found nobody and became a second person. Each such person
    // is merged into the one person their names fit (as find() now answers), when they are linked to
    // no card or persona, aren't a placeholder, and every name of theirs fits only that person, who
    // is linked or has the longer name. Nobody is deleted (merged people keep their record with
    // mergedInto); a backup of the list is saved first when anyone is merged.
    function shortNameMerges(list) {
        const live = livePeople(list).filter(p => !p.unconfirmed);
        const plan = [];
        for (const p of live) {
            if (p.link || isPersonaPerson(p)) continue;
            const names = allNames(p);
            if (!names.length || names.some(n => nameTokens(n).length < 2)) continue;
            const fits = live.filter(t => t !== p && names.every(n => allNames(t).some(full => shortFormOf(n, full))));
            if (fits.length !== 1) continue;
            const into = fits[0];
            const longer = allNames(into).some(full => names.every(n => nameTokens(full).length > nameTokens(n).length));
            if (into.link || longer) plan.push({ from: p.id, into: into.id });
        }
        // Never a chain: someone merged away can't receive anyone.
        const gone = new Set(plan.map(x => x.from));
        return plan.filter(x => !gone.has(x.into));
    }

    function foldShortNames(list, key) {
        if (isMigrationDone(list, 'names1') || isHeld(PEOPLE_OWNER, key, 'names1')) return false;
        if (!shortNameMerges(list).length) {
            list[MIGRATION_MARKS] = { ...(isPlainObject(list[MIGRATION_MARKS]) ? list[MIGRATION_MARKS] : {}), names1: { at: Date.now(), core: VERSION } };
            return true;
        }
        const result = runMigrationSync({
            owner: PEOPLE_OWNER, step: 'names1', target: list, key, backup: true,
            apply: draft => {
                const plan = shortNameMerges(draft);
                for (const { from, into } of plan) {
                    const a = draft.people[from], b = draft.people[into];
                    for (const n of allNames(a)) addAlias(b, n);
                    if (a.persona?.wrote) b.persona = { ...(b.persona || {}), wrote: true };
                    a.mergedInto = b.id;
                    a.mergedAt = Date.now();
                    b.updatedAt = Date.now();
                }
                return { notes: { merged: plan.length } };
            },
            verify: (draft, before) => {
                const ids = Object.keys(before.people || {});
                if (ids.some(id => !draft.people[id])) return 'a person went missing';
                if (ids.some(id => before.people[id].link && JSON.stringify(draft.people[id].link) !== JSON.stringify(before.people[id].link))) return 'a link changed';
                if (Object.values(draft.people).some(p => p.mergedInto && (!draft.people[p.mergedInto] || draft.people[p.mergedInto].mergedInto))) return 'a merge points nowhere';
                return true;
            },
        });
        if (result.status === 'applied') console.info(`[Neon Core] 0.5.5: ${result.notes?.merged || 0} people known by a shorter form of someone's full name were joined to them.`);
        return result.status === 'applied';
    }

    // The open chat's list (made or brought up to date first), or null outside a real chat. With
    // a key (A1: an extension finishing work for a chat that is no longer open), that chat's list,
    // as saved: nothing is seeded from the open chat.
    function openPeople(otherKey = null) {
        if (otherKey) {
            const info = currentChatInfo();
            const current = info ? chatKey(PEOPLE_OWNER) : null;
            if (otherKey !== current) {
                const store = peopleStore(true);
                if (!store) return null;
                if (!isPlainObject(store.chats[otherKey])) store.chats[otherKey] = { version: 1, people: {}, createdAt: Date.now() };
                if (!isPlainObject(store.chats[otherKey].people)) store.chats[otherKey].people = {};
                return { key: otherKey, list: store.chats[otherKey] };
            }
        }
        if (!currentChatInfo()) return null;
        peopleStore(true);
        const key = chatKey(PEOPLE_OWNER);
        const store = peopleStore(false);
        if (!key || !store) return null;
        let changed = false;
        if (!isPlainObject(store.chats[key])) {
            const parent = branchParent();
            const from = parent && isPlainObject(store.chats[parent.key]) ? parent.key : null;
            store.chats[key] = from
                ? { ...clone(store.chats[from]), inheritedFrom: from }
                : { version: 1, people: {}, createdAt: Date.now() };
            if (from) { delete store.chats[key].cards; delete store.chats[key].selectedSeen; delete store.chats[key].neonK1From; delete store.chats[key].neonMigrations; }
            peopleScan.delete(key);
            changed = true;
        }
        const list = store.chats[key];
        if (!isPlainObject(list.people)) list.people = {};
        changed = refreshPeople(list, key) || changed;
        if (changed) {
            list.updatedAt = Date.now();
            save();
            notifyPeople(key);
        }
        return { key, list };
    }

    function peopleWrite(fn, key = null) {
        const open = openPeople(key);
        if (!open) return { status: 'failed', error: 'no chat is open' };
        const result = fn(open.list);
        if (result?.changed !== false && result?.status !== 'failed' && result?.status !== 'ambiguous') {
            open.list.updatedAt = Date.now();
            save();
            notifyPeople(open.key);
        }
        if (result) delete result.changed;
        return result;
    }

    // PL1: whom Delete permanently is about: { key, list, name, person, target: { ids, names } }, or { error }.
    // ids has everyone combined into them and their former IDs; person is null for someone only a scene named.
    const EXTENSION_STORES = { neon_digital: 'neonDigitalLife', neon_pregnancy: 'neonPregnancyStore', neon_family: 'neonFamilyStore' };
    function deletionOf(who) {
        const open = openPeople();
        if (!open) return { error: 'No chat is open.' };
        const { key, list } = open;
        if (who?.name) {
            const name = removedNames(list).find(n => plainName(n) === plainName(who.name));
            return name ? { key, list, name, person: null, target: { ids: [], names: [name] } } : { error: 'Remove them from the lists first.' };
        }
        const person = resolveIn(list, who);
        if (!person || !isRemovedPerson(person)) return { error: 'Remove them from the lists first.' };
        const mine = Object.values(list.people).filter(p => resolveIn(list, p.id) === person);
        return { key, list, name: person.name, person, target: { ids: [...new Set(mine.flatMap(p => [p.id, ...(p.formerIds || [])]))], names: [...new Set(mine.flatMap(p => [...allNames(p), ...(p.formerNames || [])]))] } };
    }
    const sceneEntries = () => { const open = sceneRecord(); return open ? readOpen(open).entries : []; };
    // A name in a scene from before that person was deleted. A newer message (or a new swipe) counts again.
    function isForgottenName(list, name, index, msg = ctx()?.chat?.[index]) {
        if (!list?.forgotten?.length) return false;
        const sent = sentTime(msg?.swipe_info?.[msg?.swipe_id]?.send_date ?? msg?.send_date), mark = textMark(plainName(name));
        return list.forgotten.some(f => f.names.includes(mark) && (Number.isFinite(sent) ? sent <= f.at : index < f.until));
    }

    function selectedPersonaIds(list) {
        const context = ctx();
        const selected = String(context?.name1 ?? '').trim();
        if (!selected) return [];
        return livePeople(list).filter(p => isPersonaPerson(p) && allNames(p).some(n => nameKey(n) === nameKey(selected))).map(p => p.id);
    }

    // Every method takes an optional last argument { key }: another chat's list (A1, for work that
    // finishes after the user switched chats). Without it, the open chat's list.
    const keyOf = options => (isPlainObject(options) && options.key ? String(options.key) : null);

    const people = Object.freeze({
        version: 2,
        event: PEOPLE_EVENT,
        // { status: 'found', id, person, match } | { status: 'ambiguous', ids, people } | { status: 'none', similar? }
        find(name, options = {}) {
            const open = openPeople(keyOf(options));
            return open ? findIn(open.list, name) : { status: 'none', reason: 'no chat is open' };
        },
        // Creates a person unless the name already finds one.
        // { origin, link: { type, avatar }, force, grow, unconfirmed, formerIds, key }
        // grow (0.5.1): "Finn Halloway" joins the one person known only as "Finn" (status 'grown').
        // unconfirmed (0.5.1): a placeholder for a name that fits several people, until A11 asks.
        add(name, options = {}) {
            return peopleWrite(list => addIn(list, name, options), keyOf(options));
        },
        addName(id, name, options = {}) {
            return peopleWrite(list => {
                const person = resolveIn(list, id);
                if (!person) return { status: 'failed', error: 'no such person' };
                if (!nameKey(name) || PRONOUNS.has(nameKey(name))) return { status: 'failed', error: 'not a name' };
                const changed = addAlias(person, name);
                return { status: changed ? 'added' : 'existing', id: person.id, changed };
            }, keyOf(options));
        },
        // 0.5.11 (Digital's "Who is …?" undo): takes back a name added with addName. Never the
        // person's own name; nothing else about the person changes.
        removeName(id, name, options = {}) {
            return peopleWrite(list => {
                const person = resolveIn(list, id);
                if (!person) return { status: 'failed', error: 'no such person' };
                const key = nameKey(name);
                if (!key) return { status: 'failed', error: 'not a name' };
                if (nameKey(person.name) === key) return { status: 'failed', error: 'that is their own name' };
                const before = Array.isArray(person.names) ? person.names : [];
                const names = before.filter(n => nameKey(n) !== key);
                if (names.length === before.length) return { status: 'existing', id: person.id, changed: false };
                person.names = names;
                person.updatedAt = Date.now();
                return { status: 'removed', id: person.id, changed: true };
            }, keyOf(options));
        },
        // 0.5.1: an older ID (e.g. Digital's own from before A1) that keeps resolving to this person.
        // Refused when it is another person's ID or former ID.
        addFormerId(id, oldId, options = {}) {
            return peopleWrite(list => {
                const person = resolveIn(list, id);
                if (!person) return { status: 'failed', error: 'no such person' };
                if (String(oldId ?? '').trim() === person.id || person.formerIds?.includes(String(oldId ?? '').trim())) return { status: 'existing', id: person.id, changed: false };
                return addFormer(list, person, oldId) ? { status: 'added', id: person.id } : { status: 'failed', error: 'that ID belongs to someone else' };
            }, keyOf(options));
        },
        // The old display name stays as another name; the ID never changes.
        setDisplayName(id, name, options = {}) {
            return peopleWrite(list => {
                const person = resolveIn(list, id);
                const text = String(name ?? '').trim();
                if (!person) return { status: 'failed', error: 'no such person' };
                if (!nameKey(text) || PRONOUNS.has(nameKey(text))) return { status: 'failed', error: 'not a name' };
                if (person.name === text) return { status: 'unchanged', id: person.id, changed: false };
                const old = person.name;
                person.names = (person.names || []).filter(n => nameKey(n) !== nameKey(text));
                person.name = text;
                addAlias(person, old);
                person.updatedAt = Date.now();
                return { status: 'changed', id: person.id };
            }, keyOf(options));
        },
        // A11 (0.5.2): an unconfirmed person becomes a confirmed one ("Someone new" in Neon Digital's
        // "Who is Jordan?"), optionally with a full name; the old name stays as another name. Never merges.
        confirm(id, options = {}) {
            return peopleWrite(list => {
                const person = resolveIn(list, id);
                if (!person) return { status: 'failed', error: 'no such person' };
                const text = String(options?.name ?? '').trim();
                if (text && (!nameKey(text) || PRONOUNS.has(nameKey(text)))) return { status: 'failed', error: 'not a name' };
                let changed = false;
                if (person.unconfirmed) { delete person.unconfirmed; changed = true; }
                if (text && person.name !== text) {
                    const old = person.name;
                    person.names = (person.names || []).filter(n => nameKey(n) !== nameKey(text));
                    person.name = text;
                    addAlias(person, old);
                    changed = true;
                }
                if (changed) person.updatedAt = Date.now();
                return { status: changed ? 'confirmed' : 'unchanged', id: person.id, changed };
            }, keyOf(options));
        },
        link(id, link, options = {}) {
            return peopleWrite(list => {
                const person = resolveIn(list, id);
                if (!person) return { status: 'failed', error: 'no such person' };
                if (!link || (link.type !== 'card' && link.type !== 'persona') || !link.avatar) return { status: 'failed', error: 'a link needs a type (card or persona) and an avatar' };
                const other = livePeople(list).find(p => p !== person && sameLink(p.link, link));
                if (other) return { status: 'failed', error: `${other.name} is already linked to it (merge them instead)` };
                person.link = { type: link.type, avatar: String(link.avatar) };
                person.updatedAt = Date.now();
                return { status: 'linked', id: person.id };
            }, keyOf(options));
        },
        // 0.5.7 (M2, "Same person as…"): the open chat's two people become one, after a grouped
        // backup (the stores named in also, plus this list) so one Restore undoes it all. Never your
        // personas, a "Who is…?" placeholder, or two different cards; a card always stays (from and
        // into are swapped if needed). before(fromId, intoId) runs after the backup and before the
        // merge, so an extension can settle what would clash (e.g. two phones); if it throws, its
        // data is put back and nothing is merged. { status: 'merged', id, from, group } | { status: 'failed', error }.
        combine(fromId, intoId, { label = null, also = [], before = null } = {}) {
            const open = openPeople();
            if (!open) return { status: 'failed', error: 'no chat is open' };
            const list = open.list;
            let from = resolveIn(list, fromId);
            let into = resolveIn(list, intoId);
            if (!from || !into) return { status: 'failed', error: 'one of them is no longer in this chat' };
            if (from === into) return { status: 'failed', error: 'they are already the same person' };
            // M2 fix: any persona of yours: added or linked as one, one that wrote here, or a person
            // whose name is one of your SillyTavern personas' names.
            const personaNames = Object.values(isPlainObject(ctx()?.powerUserSettings?.personas) ? ctx().powerUserSettings.personas : {}).map(nameKey).filter(Boolean);
            const anyPersona = p => isPersonaPerson(p) || !!p.persona?.wrote || allNames(p).some(n => personaNames.includes(nameKey(n)));
            if (anyPersona(from) || anyPersona(into)) return { status: 'failed', error: 'your personas can\'t be combined with anyone' };
            if (from.unconfirmed || into.unconfirmed) return { status: 'failed', error: 'a "Who is…?" person can\'t be combined; answer their question on the Dashboard instead' };
            if (from.link && into.link && !sameLink(from.link, into.link)) return { status: 'failed', error: 'two different character cards can\'t be the same person' };
            if (from.link && !into.link) [from, into] = [into, from];
            const text = label || `${from.name} and ${into.name}`;
            const group = `same:${Date.now().toString(36)}`;
            const saved = [];
            const owners = [...new Set([...(Array.isArray(also) ? also : []), PEOPLE_OWNER])];
            for (const owner of owners) {
                const reg = chatStores.get(owner);
                let data;
                try { data = owner === PEOPLE_OWNER ? list : reg?.getStore()?.chats?.[open.key]; } catch { data = undefined; }
                const id = reg ? saveBackup({ owner, step: 'same-person', key: open.key, data: clone(data ?? null), group, groupLead: !saved.length, label: text, noPause: true, combined: { fromId: from.id, intoId: into.id, fromName: from.name, intoName: into.name } }) : null;
                if (!id) { saved.forEach(removeBackup); return { status: 'failed', error: 'the backup could not be saved, so nothing was combined' }; }
                saved.push(id);
            }
            if (typeof before === 'function') {
                try { before(from.id, into.id); } catch (error) {
                    for (const id of saved) {
                        const b = backupStore(false)?.[id];
                        const store = b && b.owner !== PEOPLE_OWNER ? chatStores.get(b.owner)?.getStore() : null;
                        if (store && isPlainObject(store.chats)) { const was = backupData(b); if (was === null || was === undefined) delete store.chats[open.key]; else store.chats[open.key] = was; }
                        removeBackup(id);
                    }
                    console.warn('[Neon Core] "Same person" was cancelled; nothing was combined.', error);
                    return { status: 'failed', error: `it couldn't be prepared (${String(error?.message ?? error)}), so nothing was combined` };
                }
            }
            for (const n of allNames(from)) addAlias(into, n);
            if (from.persona?.wrote) into.persona = { ...(into.persona || {}), wrote: true };
            from.mergedInto = into.id;
            from.mergedAt = Date.now();
            into.updatedAt = Date.now();
            list.updatedAt = Date.now();
            save();
            notifyPeople(open.key);
            return { status: 'merged', id: into.id, from: from.id, group };
        },
        // Nothing is deleted: the merged person keeps its record with "mergedInto", so its ID still resolves.
        merge(fromId, intoId, options = {}) {
            return peopleWrite(list => {
                const from = resolveIn(list, fromId);
                const into = resolveIn(list, intoId);
                if (!from || !into) return { status: 'failed', error: 'no such person' };
                if (from === into) return { status: 'failed', error: 'that is the same person' };
                if (from.link && into.link && !sameLink(from.link, into.link)) return { status: 'failed', error: 'both are linked to different cards or personas' };
                for (const n of allNames(from)) addAlias(into, n);
                if (from.link && !into.link) { into.link = from.link; delete from.link; }
                if (from.persona?.wrote) into.persona = { ...(into.persona || {}), wrote: true };
                if (!from.unconfirmed) delete into.unconfirmed;
                from.mergedInto = into.id;
                from.mergedAt = Date.now();
                into.updatedAt = Date.now();
                return { status: 'merged', id: into.id };
            }, keyOf(options));
        },
        get(id, options = {}) {
            const open = openPeople(keyOf(options));
            const person = open && resolveIn(open.list, id);
            return person ? clone(person) : null;
        },
        // 0.6.9 (NP19): the open chat's people to pick from, as Core's own dialogs list them: { id, name, tag }
        // with tag BOT, YOU or NPC, in that order. Someone only a scene has named has id null. Adds nobody.
        choices() {
            const open = sceneRecord();
            return open ? knownPeople(readOpen(open)) : [];
        },
        // PL1 (0.6.10): takes someone out of every pick list in this chat, or puts them back. who = an ID,
        // or { name } for someone only a scene has named. Nothing else about them changes.
        remove(who) {
            return peopleWrite(list => {
                if (who?.name) {
                    if (findIn(list, who.name).status !== 'none') return { status: 'failed', error: 'that name is someone in the list' };
                    if (removedNames(list).some(n => plainName(n) === plainName(who.name))) return { status: 'existing', changed: false };
                    list.removedNames = [...removedNames(list), String(who.name)];
                    return { status: 'removed' };
                }
                const person = resolveIn(list, who);
                if (!person || person.unconfirmed) return { status: 'failed', error: 'no such person' };
                if (isPersonaPerson(person) || isChatCard(person)) return { status: 'failed', error: 'your personas and this chat\'s bot always stay in the lists' };
                if (person.removed) return { status: 'existing', id: person.id, changed: false };
                person.removed = Date.now();
                return { status: 'removed', id: person.id };
            });
        },
        putBack(who) {
            return peopleWrite(list => {
                if (who?.name) {
                    const left = removedNames(list).filter(n => plainName(n) !== plainName(who.name));
                    if (left.length === removedNames(list).length) return { status: 'existing', changed: false };
                    if (left.length) list.removedNames = left; else delete list.removedNames;
                    return { status: 'back' };
                }
                const person = resolveIn(list, who);
                if (!person) return { status: 'failed', error: 'no such person' };
                if (!person.removed) return { status: 'existing', id: person.id, changed: false };
                delete person.removed;
                return { status: 'back', id: person.id };
            });
        },
        // PL1 (0.6.12): Delete permanently, for someone already removed, in the open chat only. who as for
        // remove. deletionPlan changes nothing: { status: 'ready', name, lines, stays, older } (stays: extensions
        // with data in this chat that can't take part now; older: earlier backups may still hold them) or 'failed'.
        deletionPlan(who) {
            const at = deletionOf(who);
            if (at.error) return { status: 'failed', error: at.error };
            const { key, target, person } = at, lines = [], stays = [];
            for (const owner of new Set([...chatStores.keys(), ...Object.keys(EXTENSION_STORES)])) {
                if (owner === PEOPLE_OWNER) continue;
                const reg = chatStores.get(owner);
                let record = null;
                try { record = reg ? reg.getStore()?.chats?.[key] : ctx()?.extensionSettings?.[EXTENSION_STORES[owner]]?.chats?.[key]; } catch { record = null; }
                if (!record || !person) continue;
                if (!reg?.forget) { if (!reg || reg.uses) stays.push(ownerLabel(owner)); continue; }
                let plan;
                try { plan = reg.forget.plan(record, target); }
                catch (error) { console.warn(`[Neon Core] ${reg.label} couldn't say what it would delete`, error); return { status: 'failed', name: at.name, error: `${reg.label} couldn't check its data, so nothing can be deleted now.` }; }
                if (plan?.refuse) return { status: 'failed', name: at.name, error: plan.refuse };
                lines.push(...(plan?.lines || []));
            }
            return { status: 'ready', name: at.name, lines, stays, older: Object.values(backupStore(false) ?? {}).some(b => b?.key === key) };
        },
        // Saves one grouped copy first (Neon Backups, "Undo: delete …"), then takes them out of every extension's
        // data and this list. If a part fails, everything is put back. What the chat said before now is
        // remembered as theirs (list.forgotten), so only a new mention can make them someone new.
        deletePerson(who) {
            const plan = people.deletionPlan(who);
            if (plan.status !== 'ready') return plan;
            const { key, list, target, person, name } = deletionOf(who);
            const parts = [], group = `delete:${Date.now().toString(36)}`, names = [...target.names];
            if (person) {
                for (const e of sceneEntries()) for (const n of e.who) if (findIn(list, n).status === 'found' && findIn(list, n).id === person.id) names.push(n);
                for (const [owner, reg] of chatStores) {
                    if (owner === PEOPLE_OWNER || !reg.forget) continue;
                    const record = reg.getStore()?.chats?.[key];
                    if (record && reg.forget.plan(record, target)) parts.push({ owner, reg });
                }
                parts.push({ owner: PEOPLE_OWNER });
                const saved = [];
                for (const p of parts) {
                    const data = p.reg ? p.reg.getStore().chats[key] : list;
                    p.id = saveBackup({ owner: p.owner, step: DELETED_PERSON, key, data: clone(data), group, groupLead: !saved.length, label: name, noPause: true });
                    if (!p.id) { saved.forEach(removeBackup); return { status: 'failed', name, error: 'The copy could not be saved, so nothing was deleted.' }; }
                    saved.push(p.id);
                }
                try { for (const p of parts) p.reg?.forget.apply(p.reg.getStore().chats[key], target); }
                catch (error) {
                    for (const p of parts) if (p.reg) p.reg.getStore().chats[key] = backupData(backupStore(false)[p.id]);
                    saved.forEach(removeBackup);
                    save();
                    for (const p of parts) if (p.reg) notifyRestored(p.owner, key);
                    console.warn('[Neon Core] Delete permanently was cancelled; nothing was deleted.', error);
                    return { status: 'failed', name, error: 'Something went wrong, so nothing was deleted.' };
                }
                for (const id of target.ids) delete list.people[id];
            } else {
                const left = removedNames(list).filter(n => plainName(n) !== plainName(name));
                if (left.length) list.removedNames = left; else delete list.removedNames;
            }
            list.forgotten = [...(Array.isArray(list.forgotten) ? list.forgotten : []), { names: [...new Set(names.map(n => textMark(plainName(n))))], at: Date.now(), until: ctx()?.chat?.length || 0 }];
            list.updatedAt = Date.now();
            save();
            notifyPeople(key);
            for (const p of parts) if (p.reg) notifyRestored(p.owner, key);
            return { status: 'deleted', name, ...(person ? { group } : {}) };
        },
        isRemoved(id, options = {}) {
            const open = openPeople(keyOf(options));
            return !!open && isRemovedPerson(resolveIn(open.list, id));
        },
        // Follows merges and former IDs to the current person's ID.
        resolve(id, options = {}) {
            const open = openPeople(keyOf(options));
            return open ? (resolveIn(open.list, id)?.id ?? null) : null;
        },
        list({ includeMerged = false, key = null } = {}) {
            const open = openPeople(key);
            if (!open) return [];
            return Object.values(open.list.people).filter(p => isPlainObject(p) && (includeMerged || !p.mergedInto)).map(clone);
        },
        // Yours: a persona that has written in this chat, or the selected persona.
        isUserPersona(nameOrId, options = {}) {
            const open = openPeople(keyOf(options));
            if (!open) return false;
            const person = resolveIn(open.list, nameOrId) || (() => { const r = findIn(open.list, nameOrId); return r.status === 'found' ? open.list.people[r.id] : null; })();
            if (!person || !isPersonaPerson(person)) return false;
            return !!person.persona?.wrote || selectedPersonaIds(open.list).includes(person.id);
        },
        userPersonas(options = {}) {
            const open = openPeople(keyOf(options));
            if (!open) return [];
            const selected = selectedPersonaIds(open.list);
            return livePeople(open.list).filter(p => isPersonaPerson(p) && (p.persona?.wrote || selected.includes(p.id))).map(p => p.id);
        }
    });

    registerChatStore(PEOPLE_OWNER, {
        label: 'Neon Core (people)',
        getStore: () => peopleStore(false),
        onRestore: key => { if (key) peopleScan.delete(key); else peopleScan.clear(); notifyPeople(key); }
    });

    // ===== L7: the scene and the story clock (0.6.0) =====
    // Core works the scene out from the chat each time it is asked: when, where, weather and who is
    // there, from the scene line the AI writes at the end of each reply ("[Scene | … | … | … | …]",
    // preset v2.0.22+), else the day and time of an older hearts bar (<aff>…</aff>). It saves only your
    // corrections and answers and never touches the chat, so swipes, edits, deletions, branches and
    // hidden messages are always right. No date is ever made up. The row under
    // replies, the panel, the timeline and the places are drawn from it.
    const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const MONTH_NAMES = MONTHS.map(m => m[0].toUpperCase() + m.slice(1));
    const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const WEEKDAY_NAMES = WEEKDAYS.map(d => d[0].toUpperCase() + d.slice(1));
    const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
    const WEEKDAY_RE = '(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)\\.?';
    const JUMP_DAYS = 7; // a date this many days on (or off from what the story says) is asked about
    const DAY_MIN = 1440;

    const dayNumber = (y, m, d) => Math.round(Date.UTC(y, m, d) / 86400000);
    const isRealDate = (y, m, d) => { const t = new Date(Date.UTC(y, m, d)); return t.getUTCMonth() === m && t.getUTCDate() === d; };
    const datePlus = (date, days) => { const t = new Date(Date.UTC(date.y, date.m, date.d + days)); return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate() }; };
    const timeText = min => `${(Math.floor(min / 60) % 12) || 12}:${String(min % 60).padStart(2, '0')} ${min < 720 ? 'AM' : 'PM'}`;

    // The time of day in minutes, and the text without it: "7:30 PM", "7 PM", "19:30".
    function takeTime(text) {
        const m = /(?:^|[\s,·(-])(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?\s?m\b\.?/i.exec(text) || /(?:^|[\s,·(-])(\d{1,2}):(\d{2})(?!\d)/.exec(text);
        if (!m) return { time: null, rest: text };
        let h = Number(m[1]);
        const min = Number(m[2] || 0);
        if (min > 59 || h > (m[3] ? 12 : 23)) return { time: null, rest: text };
        if (m[3]) h = (h % 12) + (m[3].toLowerCase() === 'p' ? 12 : 0);
        return { time: h * 60 + min, rest: `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}` };
    }

    // What the "when" part says. kind: 'counter' (Day 3), 'date' (month and day, the year only when
    // written), 'weekday', 'time' (only a time) or 'custom' (a made-up calendar, kept as written).
    function parseWhen(raw) {
        const text = String(raw || '').replace(/\s+/g, ' ').trim();
        if (!text) return null;
        const { time, rest } = takeTime(text);
        const body = rest.replace(/\s+/g, ' ').replace(/^[\s,·|–—-]+|[\s,·|–—-]+$/g, '').trim();
        const out = { text, time };
        if (!body) return time === null ? null : { ...out, kind: 'time' };
        const counter = /^day\s+#?(\d{1,6})$/i.exec(body);
        if (counter) return { ...out, kind: 'counter', n: Number(counter[1]) };
        const wd = new RegExp(`\\b${WEEKDAY_RE}(?![a-z])`, 'i').exec(body);
        const weekday = wd ? WEEKDAYS.indexOf(wd[1].slice(0, 3).toLowerCase()) : null;
        const bare = (wd ? body.replace(wd[0], ' ') : body).replace(/\s+/g, ' ').replace(/^[\s,·]+|[\s,·]+$/g, '');
        if (wd && !bare) return { ...out, kind: 'weekday', weekday };
        const day = '(\\d{1,2})(?:st|nd|rd|th)?', year = '(?:,?\\s+(\\d{4}))?';
        const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(bare);
        const md = new RegExp(`^${MONTH_RE}\\s+${day}${year}$`, 'i').exec(bare);
        const dm = md ? null : new RegExp(`^(?:the\\s+)?${day}\\s+(?:of\\s+)?${MONTH_RE}${year}$`, 'i').exec(bare);
        const monthOf = s => MONTHS.indexOf(s.slice(0, 3).toLowerCase());
        const date = iso ? { y: +iso[1], m: +iso[2] - 1, d: +iso[3] } : md ? { y: md[3] ? +md[3] : null, m: monthOf(md[1]), d: +md[2] } : dm ? { y: dm[3] ? +dm[3] : null, m: monthOf(dm[2]), d: +dm[1] } : null;
        if (date && date.m >= 0 && date.m < 12 && date.d >= 1 && isRealDate(date.y ?? 2024, date.m, date.d)) return { ...out, kind: 'date', date, ...(weekday === null ? {} : { weekday }) };
        // A made-up calendar: the part that stays the same from day to day, and its number.
        const num = /\d+/.exec(bare);
        return { ...out, kind: 'custom', ...(weekday === null ? {} : { weekday }), body, n: num ? Number(num[0]) : null, shape: bare.toLowerCase().replace(/(\d+)(?:st|nd|rd|th)?/, '#') };
    }

    // Days from one date to another. A year that isn't written is the one that puts them closest
    // together (or closest to what the story says passed), so Dec 31 → Jan 2 is two days.
    function dateGap(from, to, stated = null) {
        const years = [];
        if (from.y !== null && to.y !== null) years.push([from.y, to.y]);
        else if (from.y !== null) for (const k of [0, 1, -1]) years.push([from.y, from.y + k]);
        else if (to.y !== null) for (const k of [0, 1, -1]) years.push([to.y - k, to.y]);
        else {
            // No year at all: an ordinary year, unless Feb 29 needs a leap year.
            const leap = [from, to].some(x => x.m === 1 && x.d === 29);
            for (const base of leap ? [2023, 2024, 2025] : [2001]) for (const k of [0, 1, -1]) years.push([base, base + k]);
        }
        if (stated !== null) { const extra = Math.round(stated / 365.25); if (extra > 1) for (const [a, b] of [...years]) if (from.y === null || to.y === null) years.push([a, b + extra], [a - extra, b]); }
        let best = null;
        const off = gap => Math.abs(gap - (stated ?? 0));
        for (const [a, b] of years) {
            if ((from.y !== null && a !== from.y) || (to.y !== null && b !== to.y)) continue;
            if (!isRealDate(a, from.m, from.d) || !isRealDate(b, to.m, to.d)) continue;
            const gap = dayNumber(b, to.m, to.d) - dayNumber(a, from.m, from.d);
            if (!best || off(gap) < off(best.gap)) best = { gap, y: from.y !== null || to.y !== null ? b : null };
        }
        return best;
    }

    // ----- Reading one message -----
    // The text on screen: the selected swipe, and nothing while a new swipe is still being written.
    function sceneSourceText(msg) {
        if (!msg) return '';
        if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id) && msg.swipe_id >= msg.swipes.length && msg.swipes.length) return '';
        return String(msg.mes || '');
    }

    const SCENE_LINE = /^[ \t*_`]*\[[ \t]*Scene[ \t]*\|([^\]\n]*)(\]?)[ \t*_`]*$/gim;
    const AFF_TAG = /<aff>([\s\S]*?)<\/aff>/gi;
    const AFF_BARE = /^[ \t*_]*(T[ \t]*[[{]?[ \t]*-?\d+[ \t]*[\]}]?[ \t]*,?[ \t]*A[ \t]*[[{]?[ \t]*-?\d+[ \t]*[\]}]?[ \t]*,?[ \t]*J[ \t]*[[{]?[ \t]*-?\d+[ \t]*[\]}]?[ \t]*,?[ \t]*H[ \t]*[[{]?[ \t]*-?\d+[ \t]*[\]}]?[ \t]*\|[^\n]*)$/gim;

    // One part of a scene line: null for "-", nothing, or a slot copied unfilled ("{where}").
    function scenePart(raw) {
        const t = String(raw ?? '').trim();
        if (/^\{\s*(?:when|where|weather|who)\s*\}$/i.test(t)) return null;
        const v = t.replace(/^\{\s*|\s*\}$/g, '').replace(/\s+/g, ' ').trim();
        return !v || /^[-–—]+$/.test(v) ? null : v;
    }

    function parseSceneLine(text) {
        let last = null;
        for (const m of text.matchAll(SCENE_LINE)) if (m[2] || !text.slice(m.index + m[0].length).trim()) last = m;
        if (!last) return null;
        const parts = last[1].split('|');
        if (!last[2]) parts.pop(); // the reply was cut off: its last part may be half a word
        if (!parts.length) return null;
        const [when, where, weather, ...who] = parts.map(scenePart);
        const comma = where ? where.indexOf(',') : -1;
        return {
            when: when ?? null,
            where: where ? { place: (comma < 0 ? where : where.slice(0, comma)).trim(), room: comma < 0 ? null : where.slice(comma + 1).trim() || null } : null,
            weather: weather ?? null,
            who: who.filter(Boolean).join(', ').split(',').map(n => n.trim()).filter(Boolean)
        };
    }

    // The day and time an older preset wrote as the hearts bar's last part.
    function parseHeartsBarWhen(text) {
        const bars = [...text.matchAll(AFF_TAG), ...text.matchAll(AFF_BARE)];
        const parts = bars.length ? bars[bars.length - 1][1].split('|').slice(1).map(p => p.replace(/^[\s[{*_]+|[\s\]}*_]+$/g, '')) : [];
        const last = parts[parts.length - 1];
        const when = last ? parseWhen(last) : null;
        // With one part it may be the mood ("wary"): only a real day or time counts then.
        return when && (when.kind !== 'custom' || (parts.length >= 2 && (when.n !== null || when.time !== null))) ? last : null;
    }

    // ----- Time passing in the story text -----
    const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
    const NUM = `(\\d+(?:\\.\\d+)?|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[-\\s](?:one|two|three|four|five|six|seven|eight|nine)|(?:a\\s+)?couple(?:\\s+of)?|${Object.keys(NUMBER_WORDS).sort((a, b) => b.length - a.length).join('|')})`;
    const UNIT = '(minute|hour|day|night|week|month|year)s?';
    const UNIT_MINUTES = { minute: 1, hour: 60, day: DAY_MIN, night: DAY_MIN, week: 7 * DAY_MIN, month: 30.4375 * DAY_MIN, year: 365.25 * DAY_MIN };
    const VAGUE = '(?:a\\s+few|several|many|some|countless|a\\s+handful\\s+of)\\s+';
    // Clear skips count only where they set the scene, at the start of a sentence ("Three days later,
    // …"); elsewhere ("married after two years", "she'd call the next morning") they only explain a
    // date that moved. "since", "of" or "together" after one means the past, not a skip.
    const OPENING = '(?:^|[.!?…:;\\n\\r*_~([\\]—–-])[\\s"“”*_~([—–-]*(?:(?:and|then|so|but|finally|about|around|almost|nearly|exactly|just|roughly|over|it\\s+(?:was|is)|it\\s+had\\s+been)\\s*,?\\s+){0,2}';
    const PAST = '(?!\\s+(?:since|of|together|ago|with|spent|before|in)\\b)';
    const GONE = '(?!\\s+(?:since|ago)\\b)'; // "two weeks passed in silence", "… before she called": those passed
    const TIMES = '(?:day|morning|afternoon|evening|night)';
    const CLEAR_SKIPS = [
        new RegExp(`${NUM}\\s+${UNIT}\\s+later\\b`, 'gi'),
        new RegExp(`after\\s+${NUM}\\s+${UNIT}\\b${PAST}`, 'gi'),
        new RegExp(`${NUM}\\s+${UNIT}\\s+(?:had\\s+)?(?:pass(?:es|ed)?|elapsed|go(?:es)?\\s+by|gone\\s+by|went\\s+by)\\b${GONE}`, 'gi'),
        new RegExp(`over\\s+the\\s+next\\s+${NUM}\\s+${UNIT}\\b`, 'gi'),
        new RegExp(`time[-\\s]?(?:skip|jump)\\s*[:,(—–-]*\\s*(?:of\\s+)?${NUM}\\s+${UNIT}\\b`, 'gi')
    ];
    const NEXT_DAY = new RegExp(`(?:the\\s+)?(?:next|following)\\s+${TIMES}\\b`, 'gi');
    const VAGUE_SKIPS = [
        new RegExp(`(?:${VAGUE})?(?:hours|days|weeks|months|years)\\s+(?:later|(?:had\\s+)?(?:pass(?:ed)?|elapsed|gone\\s+by|go\\s+by|went\\s+by))\\b${GONE}`, 'gi'),
        new RegExp(`after\\s+${VAGUE}(?:hours|days|weeks|months|years)\\b${PAST}`, 'gi'),
        /(?:some\s+time|a\s+while|quite\s+a\s+while|much)\s+later\b/gi,
        /(?:some\s+)?time\s+(?:had\s+)?(?:passed|elapsed|gone\s+by|went\s+by|slipped\s+by)\b/gi
    ];
    // Only ever explains a date that moved; never moves the clock or asks by itself.
    const TIME_HINTS = /\b(?:(?:next|following|coming)\s+(?:week|weekend|month|season|spring|summer|autumn|fall|winter|year)|(?:days|weeks|months|years)\s+(?:\w+\s+){0,2}(?:into|after|blurred|later)|(?:the\s+)?(?:next|following)\s+(?:few|several|couple)\s+(?:of\s+)?(?:days|weeks|months)|time[-\s]?(?:skip|jump))\b/gi;
    // The days such words can stand for, [at least, at most]: "five minutes", "hours later" or "twenty
    // years into knowing someone" don't explain a date that moved two weeks.
    function reachOf(words) {
        const w = String(words).toLowerCase(), next = /next|following|coming/.test(w);
        if (/minute|hour/.test(w)) return [0, 0];
        if (/year|season|spring|summer|autumn|fall|winter/.test(w)) return [next ? 0 : 180, next ? 800 : Infinity];
        if (/month/.test(w)) return [next ? 0 : 28, next && !/few|several|couple/.test(w) ? 62 : Infinity];
        if (/week/.test(w)) return next && !/few|several|couple/.test(w) ? [0, 20] : [7, 180];
        if (/day|morning|afternoon|evening|night/.test(w)) return [0, next && !/few|several|couple/.test(w) ? 2 : 60];
        return [0, Infinity];
    }
    const explains = (skip, gap) => skip.hints.some(([least, most]) => gap >= least && gap <= most);

    // Story text only: no spoken lines, texts, notices, cards, code, scene line or hearts bar.
    function storyText(text) {
        return String(text || '')
            .replace(/```[\s\S]*?(?:```|$)/g, ' ')
            .replace(/<(NEON[A-Z]+)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
            .replace(AFF_TAG, ' ').replace(AFF_BARE, ' ').replace(SCENE_LINE, ' ')
            .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>\n]*>/g, ' ')
            .replace(/"[^"\n]*"/g, '" "').replace(/“[^”\n]*”/g, '" "').replace(/(^|\s)‘[^’\n]*’(?=[\s.,!?]|$)/g, '$1');
    }

    const amountOf = raw => {
        const v = String(raw).toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
        if (/^[\d.]+$/.test(v)) return Number(v);
        if (/couple/.test(v)) return 2;
        return v.split(' ').reduce((n, w) => n + (NUMBER_WORDS[w] || 0), 0);
    };
    const notReal = before => /(?:felt|feels|seemed|seems)\s+like|as\s+(?:if|though)|imagined|wondered\s+what|thought\s+about|dream(?:ed|t)\s+of/i.test(before.slice(-70));

    // { minutes, days, vague, hints, quotes }: what the story text says passed in this message. hints:
    // the lengths (reachOf) that could explain a date that moved.
    function readSkips(text) {
        const story = storyText(text);
        const out = { minutes: 0, days: 0, vague: null, hints: [], quotes: [] };
        if (!/later|after|next|following|pass|elaps|gone|go(?:es)?\s+by|went|slipped|skip|jump|into|blurred/i.test(story)) return out;
        const opens = index => new RegExp(`${OPENING}$`, 'i').test(story.slice(Math.max(0, index - 60), index)) || !story.slice(0, index).trim();
        const taken = [];
        const free = m => !taken.some(([a, b]) => m.index < b && m.index + m[0].length > a);
        const wordStart = m => !/[\w’']/.test(story[m.index - 1] || ' ');
        const visit = (re, use) => { for (const m of story.matchAll(re)) if (wordStart(m) && free(m) && !notReal(story.slice(0, m.index))) use(m); };
        const take = m => { taken.push([m.index, m.index + m[0].length]); if (out.quotes.length < 3) out.quotes.push(m[0].replace(/\s+/g, ' ').trim()); };
        for (const re of CLEAR_SKIPS) visit(re, m => {
            const amount = amountOf(m[1]), unit = m[2].toLowerCase();
            if (!amount) return;
            if (!opens(m.index)) {
                taken.push([m.index, m.index + m[0].length]); // "two days later" isn't also "days later"
                const days = amount * UNIT_MINUTES[unit] / DAY_MIN, give = Math.max(JUMP_DAYS - 1, days * 0.15);
                out.hints.push(days < 1 ? [0, 0] : [days - give, days + give]);
                return;
            }
            take(m);
            if (unit === 'minute' || unit === 'hour') out.minutes += amount * UNIT_MINUTES[unit];
            else out.days += Math.round(amount * UNIT_MINUTES[unit] / DAY_MIN);
        });
        visit(NEXT_DAY, m => { if (!opens(m.index)) return; take(m); out.days += 1; });
        for (const re of VAGUE_SKIPS) visit(re, m => { out.hints.push(reachOf(m[0])); if (!opens(m.index)) return; take(m); out.vague = out.vague || m[0].replace(/\s+/g, ' ').trim(); });
        for (const m of story.matchAll(TIME_HINTS)) if (free(m)) out.hints.push(reachOf(m[0]));
        return out;
    }

    // Read once per text: a message that hasn't changed is never read again.
    let sceneCache = { key: null, read: [] };
    function readMessage(i, msg) {
        const text = sceneSourceText(msg);
        const user = !!msg?.is_user;
        const old = sceneCache.read[i];
        if (old && old.text === text && old.user === user) return old;
        const line = user ? null : parseSceneLine(text);
        const barWhen = user || line?.when ? null : parseHeartsBarWhen(text);
        const when = parseWhen(line?.when || barWhen || '');
        return (sceneCache.read[i] = { text, user, line, when, source: line ? 'scene-line' : barWhen ? 'hearts-bar' : null, whenSource: when ? (line?.when ? 'scene-line' : 'hearts-bar') : null, skips: readSkips(text) });
    }

    // ----- Your corrections and answers (0.6.1) -----
    // Saved in Core's own settings only (neonCore.modules.scene.chats[key]), never in the chat:
    // { version, askFrom, notes, places?, placesApart? }. A note is a correction ({ type: 'fix', field, value, wrote }) or an
    // answer ({ type: 'answer', why, choice, days?, wrote }) and belongs to one version (swipe) of one
    // message, found again by the time SillyTavern gave it: it rests while another swipe shows, comes
    // back with it, follows the message when others are deleted, and goes when the message is deleted.
    // `wrote` is what the AI had written there; once you edit that part of the message, your edit wins.
    // askFrom: Core asks only about messages from here on, so an older chat doesn't fill with questions.
    // An earlier message counts as new too while it shows a version written since (a new swipe).
    const SCENE_MODULE = 'scene';
    const SCENE_OWNER = 'neon_core_scene';
    const SCENE_EVENT = 'neon-core-scene-changed';
    const SCENE_FIELDS = ['when', 'where', 'weather', 'who'];

    function sceneStore(create) {
        const bucket = moduleBucket(SCENE_MODULE, create);
        return bucket && isPlainObject(bucket.chats) ? bucket : null;
    }

    // The open chat's record, made the first time its scene is read. A branch starts with a copy of
    // its parent's, with the notes whose message is in the branch.
    function sceneRecord() {
        const chatNow = ctx()?.chat;
        if (!currentChatInfo() || !Array.isArray(chatNow)) return null;
        sceneStore(true);
        const key = chatKey(SCENE_OWNER);
        const store = sceneStore(false);
        if (!key || !store) return null;
        let rec = store.chats[key];
        if (!isPlainObject(rec)) {
            const parent = branchParent();
            const from = parent && isPlainObject(store.chats[parent.key]) ? store.chats[parent.key] : null;
            const notes = from && Array.isArray(from.notes) ? clone(from.notes) : [];
            const spots = locateNotes(notes, chatNow);
            rec = store.chats[key] = {
                version: 1,
                askFrom: from ? Math.min(from.askFrom || 0, chatNow.length) : (chatNow.length <= 1 ? 0 : chatNow.length),
                notes: notes.filter(n => spots.get(n.id).at !== 'gone'),
                ...(from?.places?.length ? { places: clone(from.places) } : {}), ...(from?.placesApart?.length ? { placesApart: clone(from.placesApart) } : {}),
                ...(from ? { inheritedFrom: parent.key } : {}), createdAt: from?.createdAt || Date.now()
            };
            save();
        }
        if (!Array.isArray(rec.notes)) rec.notes = [];
        // Messages were deleted: what comes next is new.
        if (rec.askFrom > chatNow.length) { rec.askFrom = chatNow.length; save(); }
        if (keepNotesInStep(rec, chatNow)) save();
        return { key, rec, chat: chatNow };
    }

    // Each note remembers its message as it is now (its place, time and words), so it is still found
    // after you edit the message and then press Continue.
    function keepNotesInStep(rec, chat) {
        if (!rec.notes.length) return false;
        const spots = locateNotes(rec.notes, chat);
        let changed = false;
        for (const n of rec.notes) {
            const spot = spots.get(n.id);
            if (spot.at !== 'here') continue;
            const now = messageStamp(chat, spot.index);
            if (Object.keys(now).every(k => n[k] === now[k])) continue;
            Object.assign(n, now);
            changed = true;
        }
        return changed;
    }

    function messageStamp(chat, index) {
        const msg = chat[index], text = String(msg.mes ?? '');
        return { index, sent: String(msg.send_date ?? ''), swipe: Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0, mark: textMark(text), len: text.length };
    }

    const sceneChanged = key => { try { globalThis.dispatchEvent?.(new CustomEvent(SCENE_EVENT, { detail: { key } })); } catch { /* no listeners */ } };

    function textMark(text) {
        let h = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
        return (h >>> 0).toString(36);
    }

    // Where each note's message is now: { at: 'here', index }, 'resting' (another swipe shows), 'gone',
    // or 'unsure' (kept, not used).
    function locateNotes(notes, chat) {
        const out = new Map();
        if (!notes.length) return out;
        const bySent = new Map(), all = [];
        const add = (sent, v) => { all.push(v); const s = String(sent ?? ''); if (!s) return; if (!bySent.has(s)) bySent.set(s, []); bySent.get(s).push(v); };
        chat.forEach((msg, index) => {
            if (!msg) return;
            const cur = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
            const swipes = Array.isArray(msg.swipes) ? msg.swipes : [];
            if (!swipes.length || cur < swipes.length) add(msg.send_date, { index, swipe: cur, here: true, text: () => String(msg.mes ?? '') });
            swipes.forEach((s, i) => { if (i !== cur) add(msg.swipe_info?.[i]?.send_date, { index, swipe: i, here: false, text: () => String(s ?? '') }); });
        });
        for (const n of notes) {
            const same = v => textMark(v.text()) === n.mark;
            let c = bySent.get(n.sent) || [];
            if (c.length > 1) { const exact = c.filter(same); c = exact.length ? exact : c.filter(v => v.index === n.index && v.swipe === n.swipe); if (!c.length) { out.set(n.id, { at: 'unsure' }); continue; } }
            // Its time changed (Continue adds to the reply) or was never there: the same words, or more of them.
            if (!c.length) c = all.filter(v => v.index === n.index && textMark(v.text().slice(0, n.len)) === n.mark);
            if (!c.length) c = all.filter(same);
            const v = c.find(x => x.here && x.index === n.index) || c.find(x => x.here) || c[0];
            out.set(n.id, v ? { at: v.here ? 'here' : 'resting', index: v.index } : { at: n.sent ? 'gone' : 'unsure' });
        }
        return out;
    }

    function newNote(chat, index, fields) {
        return { id: `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, ...fields, ...messageStamp(chat, index), at: Date.now() };
    }

    // A message (or a swipe) was deleted: its notes go. Ones Core isn't sure about stay.
    function dropDeletedNotes() {
        const key = currentChatInfo() ? chatKey() : null;
        const rec = key ? sceneStore(false)?.chats?.[key] : null;
        if (!Array.isArray(rec?.notes) || !rec.notes.length) return;
        const spots = locateNotes(rec.notes, ctx()?.chat || []);
        const kept = rec.notes.filter(n => spots.get(n.id).at !== 'gone');
        if (kept.length === rec.notes.length) return;
        rec.notes = kept;
        save();
        sceneChanged(key);
    }

    // ----- Comparing and writing the parts -----
    const plainName = s => String(s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '');
    function partText(field, v) {
        if (v === null || v === undefined) return null;
        if (field === 'where') return [v.place, v.room].filter(Boolean).join(', ') || null;
        if (field === 'who') return v.join(', ') || null;
        return (field === 'when' ? v.text : v) || null;
    }
    function samePart(field, a, b) {
        if (field === 'who') { const k = l => (l || []).map(plainName).sort().join('|'); return k(a) === k(b); }
        return plainName(partText(field, a)) === plainName(partText(field, b));
    }

    // ----- Your names for places (0.6.4) -----
    // rec.places: what you changed on the Places tab, oldest first: { id, batch, type, from, to }, each
    // side { place, room }. A place's name in the story goes through them in that order; rules of one
    // batch (the rooms you changed in one go) are read together, so two rooms can swap names. The old
    // names in the chat, and the AI writing them again, therefore still mean the same place.
    // rec.placesApart: suggestions you said no to.
    const samePlace = (a, b) => plainName(a?.place) === plainName(b?.place) && plainName(a?.room) === plainName(b?.room);
    function namePlace(rules, where) {
        if (!where?.place || !rules?.length) return where;
        let now = where;
        for (let i = 0; i < rules.length;) {
            let end = i + 1;
            while (end < rules.length && rules[end].batch === rules[i].batch) end++;
            const r = rules.slice(i, end).find(x => (x.from.room ? samePlace(x.from, now) : plainName(x.from.place) === plainName(now.place)));
            if (r) now = { place: r.to.place, room: (r.from.room ? r.to.room : now.room || r.to.room) || null };
            i = end;
        }
        return now;
    }

    // A "when" in words, moved on by some days, with this time of day (null: not known).
    function whenText(when, moved, time) {
        const tail = time === null ? '' : `, ${timeText(time)}`;
        const wd = when.weekday === undefined ? '' : WEEKDAY_NAMES[(when.weekday + moved % 7 + 7) % 7];
        if (when.kind === 'counter') return `Day ${when.n + moved}${tail}`;
        if (when.kind === 'date') {
            const to = datePlus({ ...when.date, y: when.date.y ?? 2001 }, moved);
            return `${wd ? `${wd} ` : ''}${MONTH_NAMES[to.m]} ${to.d}${/\d{4}/.test(when.text) ? `, ${to.y}` : ''}${tail}`;
        }
        if (when.kind === 'weekday') return `${wd}${tail}`;
        if (when.kind === 'time') return time === null ? when.text : timeText(time);
        return moved ? when.text : `${when.body}${tail}`; // a made-up calendar can't be worked out
    }

    // The same as a parsed "when", keeping a year that is known but not written. Null when it can't be worked out.
    function movedWhen(when, days, time) {
        if (when.kind === 'custom' && days) return null;
        const out = parseWhen(whenText(when, days, time));
        if (out?.date && out.date.y === null && when.date?.y != null) out.date.y = datePlus(when.date, days).y;
        return out;
    }

    // Days from one "when" to another, or null when the two can't be compared.
    function dayGap(a, b, stated) {
        if (a.kind === 'date' && b.kind === 'date') return dateGap(a.date, b.date, stated)?.gap ?? null;
        if (a.kind === 'counter' && b.kind === 'counter') return b.n - a.n;
        if (a.kind === 'custom' && b.kind === 'custom') return a.body.toLowerCase() === b.body.toLowerCase() ? 0 : (a.shape === b.shape && a.n !== null && b.n !== null ? b.n - a.n : null);
        if (a.weekday !== undefined && b.weekday !== undefined && (a.kind === 'weekday' || b.kind === 'weekday')) return (b.weekday - a.weekday + 7) % 7;
        if (a.kind === 'time' || b.kind === 'time') return a.time !== null && b.time !== null && b.time < a.time ? 1 : 0;
        return null;
    }

    // You corrected a date and the AI wrote the next one: does it carry on from yours ('mine'), from the
    // wrong one ('shift': the same correction applies), or can't Core tell ('unclear')?
    function followsFrom(fix, now, stated) {
        const wrong = fix.rejected, mine = fix.value;
        const gap = wrong ? dayGap(wrong, now, stated) : null;
        if (gap === null) return { as: 'mine' };
        const cost = (from, g) => {
            if (g === null) return null;
            if (stated !== null) return Math.abs(g - stated) * DAY_MIN;
            const min = g * DAY_MIN + (from.time !== null && now.time !== null ? now.time - from.time : 0);
            return min < 0 ? Infinity : min;
        };
        const w = cost(wrong, gap);
        if (!mine) return { as: w <= DAY_MIN ? 'shift' : 'mine', when: null };
        // The same distance from yours as the AI's date is from the wrong one.
        const timed = mine.time !== null && wrong.time !== null && now.time !== null;
        const total = timed ? mine.time + gap * DAY_MIN + now.time - wrong.time : 0;
        const days = timed ? Math.floor(total / DAY_MIN) : gap;
        const shifted = days < 0 ? null : movedWhen(mine, days, timed ? total - days * DAY_MIN : now.time);
        const c = cost(mine, dayGap(mine, now, stated));
        if (!shifted || w === Infinity) return { as: 'mine' };
        if (c === null || c === Infinity) return { as: 'shift', when: shifted };
        // The AI has already gone on from the wrong date once: it is still doing so.
        if (fix.sure && w < c) return { as: 'shift', when: shifted };
        const lo = Math.min(w, c), hi = Math.max(w, c);
        const clearly = stated !== null ? lo === 0 && hi > 0 : lo <= DAY_MIN && hi >= 4 * Math.max(lo, 30);
        if (clearly) return w < c ? { as: 'shift', when: shifted } : { as: 'mine' };
        // Only a different time of day: the AI's is close enough.
        return dayGap(mine, wrong, null) === 0 ? { as: 'mine' } : { as: 'unclear', when: shifted };
    }

    // Does the story text go to this place (rather than only the AI's scene line naming it again)?
    const GOING = /\b(?:back|return\w*|go(?:es|ing)?|went|walk\w*|head\w*|step\w*|enter\w*|follow\w*|leads?|led|carr(?:y|ies|ied)|cross\w*|mov(?:e|es|ed|ing)|drag\w*|pull\w*|push\w*|slip\w*|runs?|ran|rush\w*|climb\w*|reach\w*|arriv\w*|comes?|came|into|inside|towards?)\b/i;
    // written: the same place as the AI named it, before your names for places.
    function storyGoesTo(texts, raw, value, written = raw) {
        const part = raw?.room && plainName(raw.room) !== plainName(value?.room) ? 'room' : 'place';
        const names = [...new Set([raw, written].map(w => plainName(w?.[part])).filter(Boolean))];
        if (!names.length || (value && !raw.room && plainName(raw.place) === plainName(value.place))) return false;
        return texts.some(t => storyText(t).split(/[.!?…\n]+/).some(s => names.some(name => {
            const at = ` ${plainName(s)} `.indexOf(` ${name} `);
            return at >= 0 && GOING.test(` ${plainName(s)} `.slice(0, at));
        })));
    }

    // ----- The clock -----
    // How many days on a new "when" is from the last one of its kind: { gap } or null when it can't be known.
    function gapSince(anchors, when, stated, now) {
        const near = (base, n) => { if (stated === null) return base; const k = Math.max(0, Math.round((stated - base) / n)); return base + k * n; };
        if (when.kind === 'counter' && anchors.counter) return { gap: when.n - anchors.counter.n, days: anchors.counter.days };
        if (when.kind === 'date' && anchors.date) { const g = dateGap(anchors.date.date, when.date, stated === null ? null : stated + (now - anchors.date.days)); return g && { gap: g.gap, y: g.y, days: anchors.date.days }; }
        if (when.kind === 'weekday' && anchors.weekday) return { gap: near((when.weekday - anchors.weekday.weekday + 7) % 7, 7), days: anchors.weekday.days };
        if (when.kind === 'custom' && anchors.custom) {
            const gap = dayGap({ ...anchors.custom, kind: 'custom' }, when);
            if (gap !== null) return { gap, days: anchors.custom.days };
        }
        return null;
    }

    const QUESTION_CHOICES = {
        jump: ['passed', 'wrong', 'flashback'], backwards: ['right', 'wrong', 'flashback'], disagree: ['date', 'story', 'length'],
        unclear: ['length'], length: ['length'], return: ['yes', 'no'], follow: ['right', 'shift']
    };

    // The AI's replies: not yours, not SillyTavern's notes or narrator lines.
    const isReply = msg => !!msg && !msg.is_user && !msg.extra?.type;

    // The whole chat, first message to last, with your corrections and answers. Returns the scene now,
    // the clock, what needs asking, and one entry per reply that says something about the scene (the
    // timeline is made from them).
    function computeScene(chat, rec) {
        const scene = { when: null, where: null, weather: null, who: [], index: null };
        const entries = [], questions = [], replies = []; // replies: every AI reply, for the scene bar
        let days = 0;            // story days since the first known moment, as counted at the last known "when"
        let last = null;         // the last known "when": { when, index, source }
        let anchors = {};        // the last "when" of each kind, with the day it was
        let skip = null;         // what the story said passed since then
        let flash = null;        // in a flashback: the anchors and "when" to come back to; the days stand still
        let lastReply = null, prevUserSkip = null, started = false, older = 0, lineSeen = false;
        let head = 0;            // of those days, the ones before the story's first message (it began on "Day 5")
        let since = [];          // the texts since the last scene line
        const named = w => namePlace(rec.places, w); // your names for places
        const carried = {};      // corrections the AI hasn't caught up with yet: { rejected, value, id }
        const newSkip = () => ({ days: 0, minutes: 0, vague: null, hints: [], quotes: [], index: null, vagueIndex: null });
        const clear = s => s.days > 0 || s.minutes > 0;
        // Days the clear skips add: hours count from the last known time of day.
        const skipDays = s => s.days + Math.floor(((last?.when.time ?? 0) + s.minutes) / DAY_MIN);
        skip = newSkip();

        // Your notes by message; one whose part you have since edited in the message no longer counts.
        const spots = locateNotes(rec.notes, chat);
        const notesAt = new Map(), noteStatus = {};
        for (const n of rec.notes) {
            const spot = spots.get(n.id);
            noteStatus[n.id] = { status: spot.at, index: spot.index ?? n.index };
            if (spot.at !== 'here') continue;
            if (!notesAt.has(spot.index)) notesAt.set(spot.index, { fix: {}, answer: {} });
            const slot = notesAt.get(spot.index);
            if (n.type === 'fix') slot.fix[n.field] = n; else slot.answer[n.why] = n;
        }
        const using = (n, wrote) => {
            if (!n) return null;
            const ok = plainName(n.wrote) === plainName(wrote);
            noteStatus[n.id].status = ok ? 'used' : 'edited';
            return ok ? n : null;
        };
        const fromBefore = i => i < rec.askFrom && !(sentTime(chat[i]?.send_date) > rec.createdAt);
        const ask = (why, index, more) => {
            // Before Core kept this chat's clock: not asked (a question about your own correction always is).
            if (fromBefore(index) && why !== 'return' && why !== 'follow') { older++; return; }
            questions.push({ id: `${why}@${index}`, why, index, choices: QUESTION_CHOICES[why], ...more });
        };

        chat.forEach((msg, i) => {
            // SillyTavern's own notes (help, comments) aren't story; hidden story messages are.
            if (!msg || (msg.is_system && msg.extra?.type && msg.extra.type !== 'narrator')) return;
            const r = readMessage(i, msg);
            const own = notesAt.get(i) || { fix: {}, answer: {} };
            if (!r.user && r.text) lastReply = i;
            // The reply repeating the skip you just wrote counts once.
            const s = r.skips;
            const before = !r.user && prevUserSkip?.index === i - 1 ? prevUserSkip : null;
            const echo = before && (clear(s) || clear(before) ? s.days === before.days && s.minutes === before.minutes : !!s.vague && before.vague);
            prevUserSkip = r.user && (clear(s) || s.vague) ? { index: i, days: s.days, minutes: s.minutes, vague: !!s.vague } : null;
            if (!echo) {
                skip.days += s.days; skip.minutes += s.minutes;
                if (clear(s) || s.vague) { skip.index = i; skip.quotes.push(...s.quotes); }
                if (s.vague && !clear(s)) {
                    const told = using(own.answer.length, s.vague);
                    if (told) skip.days += told.days; else { skip.vague = s.vague; skip.vagueIndex = i; }
                }
            }
            skip.hints.push(...s.hints);
            since.push(r.text);
            const fixed = {};

            // ----- When -----
            const wroteWhen = r.when?.text ?? null;
            const fixWhen = using(own.fix.when, wroteWhen);
            let when = r.when ? clone(r.when) : null;
            const stated = clear(skip) ? skipDays(skip) : null;
            let unsure = null; // the date may still follow the wrong one: ask only that
            if (fixWhen) {
                when = fixWhen.value ? parseWhen(fixWhen.value) : null;
                carried.when = { rejected: r.when ? clone(r.when) : (carried.when?.rejected ?? last?.when ?? null), value: when, id: fixWhen.id };
                fixed.when = { id: fixWhen.id, wrote: wroteWhen };
            } else if (when && carried.when) {
                const f = followsFrom(carried.when, when, stated);
                const told = f.as === 'unclear' ? using(own.answer.follow, wroteWhen) : null;
                if (f.as === 'shift' || told?.choice === 'shift') {
                    carried.when = { rejected: when, value: f.when, id: carried.when.id, sure: true };
                    fixed.when = { id: carried.when.id, wrote: wroteWhen, carried: true };
                    when = f.when;
                } else {
                    if (f.as === 'unclear' && !told) unsure = { yours: carried.when.value.text, suggest: f.when.text };
                    delete carried.when;
                }
            }
            if (fixed.when && !when) { last = null; anchors = {}; skip = newSkip(); }
            if (when) {
                if (!started) {
                    days = stated || 0;
                    if (when.kind === 'counter') days = Math.max(days, when.n - 1);
                    head = days - (stated || 0);
                } else {
                    let g = gapSince(anchors, when, stated, days);
                    if (flash) {
                        // Back at the time before the flashback, or still in it?
                        const back = gapSince(flash.anchors, when, stated, days);
                        const gap = back ? back.days + back.gap - days : null;
                        const inside = g ? g.days + g.gap - days : null;
                        const home = gap !== null && gap >= 0 && (gap < JUMP_DAYS || gap === stated);
                        if (home || (inside !== null && (inside < 0 || inside >= JUMP_DAYS) && inside !== stated)) {
                            anchors = flash.anchors; last = flash.last; flash = null; g = back;
                        }
                    }
                    if (!flash) {
                        const gap = g ? g.days + g.gap - days : null;
                        if (g?.y != null && when.date) when.date.y = g.y;
                        const old = fromBefore(i);
                        // Something to ask, unless you've answered it here or the date is your own.
                        const question = (why, counted, ifOld = counted) => {
                            const told = using(own.answer[why], wroteWhen);
                            if (told?.choice === 'flashback') { flash = { anchors, last }; anchors = {}; return; }
                            if (told) days += told.choice === 'length' ? told.days : told.choice === 'right' ? 0 : gap;
                            else {
                                const next = last ? movedWhen(last.when, stated || 0, when.time) : null;
                                if (!unsure) ask(why, i, { from: last ? { text: last.when.text, index: last.index } : null, to: when.text, gap, stated, said: skip.quotes.slice(0, 3), counted, suggest: next?.text ?? null });
                                days += old ? ifOld : counted;
                            }
                            anchors = {};
                        };
                        if (fixWhen) { days += gap === null ? stated || 0 : Math.max(0, gap); if (gap === null || gap < 0) anchors = {}; }
                        else if (gap === null) {
                            // The first real date, or a new way of writing it: the story says how long, else
                            // an earlier time of day means the next day. A made-up month that changed: ask.
                            if (stated !== null) days += stated;
                            else if (when.kind === 'custom' && anchors.custom) question('unclear', 0);
                            else if (last && when.kind !== 'time' && when.time !== null && last.when.time !== null && when.time < last.when.time) days += 1;
                        } else if (gap < 0) question('backwards', 0);
                        else if (stated !== null && Math.abs(gap - stated) >= JUMP_DAYS) question('disagree', Math.min(gap, stated));
                        else if (stated === null && gap >= JUMP_DAYS && !explains(skip, gap)) question('jump', 0, gap);
                        else days += gap;
                    }
                }
                if (unsure) ask('follow', i, { to: when.text, ...unsure });
                // Every kind this "when" gives becomes the newest of its kind.
                if (when.kind === 'counter') anchors.counter = { n: when.n, days };
                if (when.kind === 'custom') anchors.custom = { body: when.body, shape: when.shape, n: when.n, days };
                if (when.kind === 'date') {
                    // A year the story has given stays known.
                    if (when.date.y === null && anchors.date?.date.y != null) when.date.y = anchors.date.date.y;
                    anchors.date = { date: when.date, days };
                }
                if (when.weekday !== undefined) anchors.weekday = { weekday: when.weekday, days };
                last = { when, index: i, source: r.whenSource || 'correction', days };
                started = true;
                skip = newSkip();
            }

            // ----- Where, weather and who's there -----
            for (const field of ['where', 'weather', 'who']) {
                const written = r.line ? r.line[field] : null, wrote = partText(field, written);
                const raw = field === 'where' ? named(written) : written;
                const fix = using(own.fix[field], wrote);
                if (fix) {
                    const value = field === 'where' ? named(fix.value) : fix.value;
                    carried[field] = { rejected: r.line ? raw : (carried[field]?.rejected ?? scene[field]), wrote: r.line ? wrote : (carried[field]?.wrote ?? partText(field, scene[field])), value, id: fix.id };
                    scene[field] = clone(value);
                    fixed[field] = { id: fix.id, wrote };
                    continue;
                }
                if (!r.line) continue;
                const c = carried[field];
                // The AI caught up with your correction, or the scene moved on: the correction is done.
                let keep = !!c && !samePart(field, raw, c.value) && samePart(field, raw, c.rejected);
                if (keep && field === 'where' && storyGoesTo(since, raw, c.value, written)) {
                    const told = using(own.answer.return, wrote);
                    if (told) keep = told.choice === 'no';
                    else ask('return', i, { place: partText(field, raw), yours: partText(field, c.value) });
                }
                if (keep) fixed[field] = { id: c.id, wrote, carried: true };
                else delete carried[field];
                scene[field] = clone(keep ? c.value : raw);
            }
            if (r.line) since = [];
            const touched = Object.keys(fixed).length > 0;
            if (r.line || SCENE_FIELDS.some(f => f !== 'when' && fixed[f])) scene.index = i;
            if (r.line || r.when || touched) entries.push({
                index: i, source: r.source || 'correction', day: days + (started || flash ? 0 : skipDays(skip)), when: when?.text ?? null, whenSource: when ? r.whenSource || 'correction' : null, time: when?.time ?? null,
                where: r.line || fixed.where ? clone(scene.where) : null, weather: r.line || fixed.weather ? scene.weather : null, who: r.line || fixed.who ? clone(scene.who) || [] : [],
                ...(touched ? { fixed } : {}), ...(flash ? { flashback: true } : {})
            });
            if (r.line) lineSeen = true;
            if (isReply(msg) && r.text) {
                const onward = when || !last ? null : whenAfter(last.when, clear(skip) ? skipDays(skip) : 0, skip.days ? null : skip.minutes);
                // Its place shows under a name of yours: the AI is given that name too.
                const renamed = !!r.line?.where && !fixed.where && partText('where', r.line.where) !== partText('where', scene.where);
                replies.push({
                    index: i, when: when?.text ?? onward?.text ?? null, known: !!when, line: !!r.line, lineSeen, bar: /<aff>/i.test(r.text),
                    ownDate: r.source === 'hearts-bar', fixedWhen: !!fixed.when, touched, renamed, fixed,
                    ...(touched || renamed ? { scene: clone({ where: scene.where, weather: scene.weather, who: scene.who }) } : {})
                });
            }
        });

        // Clear skips since the last known "when" move the clock; a vague one with no date after it is asked about.
        const moved = clear(skip) ? skipDays(skip) : 0;
        // With no date at all, only when an extension counts days in this chat.
        if (skip.vague && (last || daysCounted())) ask('length', skip.vagueIndex, { from: last ? { text: last.when.text, index: last.index } : null, to: null, gap: null, stated: null, said: [skip.vague], counted: 0 });
        if (last) scene.when = {
            ...whenAfter(last.when, moved, skip.days ? null : skip.minutes),
            written: last.when.text, kind: last.when.kind, source: last.source, index: last.index,
            moved, lastKnown: lastReply !== null && last.index < lastReply, ...(flash ? { flashback: true } : {})
        };
        if (!scene.who) scene.who = [];
        const total = days + (flash ? 0 : moved);
        return {
            // "last known": the newest reply has no scene line of its own.
            scene: {
                ...scene, lastKnown: scene.index !== null && lastReply !== null && scene.index < lastReply,
                corrected: Object.fromEntries(Object.entries(carried).map(([f, c]) => [f, { id: c.id, wrote: 'wrote' in c ? c.wrote : partText(f, c.rejected) }]))
            },
            clock: { started, days: total, day: started || moved ? total + 1 : null }, passed: total - head,
            // The time of day that goes with those days (minutes), null when the story hasn't given one.
            time: (flash ? flash.last?.when.time : scene.when?.time) ?? null, onlyTime: last?.when.kind === 'time',
            questions, older, entries, replies, noteStatus, newest: lastReply, messages: chat.length
        };
    }

    // The last known "when", moved on by a clear skip. Never invents: a part that can't be known goes.
    function whenAfter(when, moved, minutes) {
        if (!moved && !minutes) return { text: when.text, time: when.time };
        const time = when.time !== null && minutes ? Math.round(when.time + minutes) % DAY_MIN : (moved ? null : when.time);
        return { text: whenText(when, moved, time), time };
    }

    const readOpen = open => {
        if (sceneCache.key !== open.key) sceneCache = { key: open.key, read: [] };
        sceneCache.read.length = Math.min(sceneCache.read.length, open.chat.length);
        return computeScene(open.chat, open.rec);
    };

    // What you typed for a part, in the shape Core uses. { value } or { error }; null means "not set".
    function readValue(field, v) {
        if (field === 'who') {
            const names = (Array.isArray(v) ? v : String(v ?? '').split(',')).map(n => String(n).replace(/[|\]\n]+/g, ' ').trim()).filter(n => n && !/^[-–—]+$/.test(n));
            return { value: names.filter((n, i) => names.findIndex(x => plainName(x) === plainName(n)) === i) };
        }
        const text = String((field === 'where' && isPlainObject(v) ? partText('where', v) : v) ?? '').replace(/[|\]\n]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (!text || /^[-–—]+$/.test(text)) return { value: null };
        if (field === 'weather') return { value: text };
        if (field === 'where') { const [place, ...room] = text.split(','); return place.trim() ? { value: { place: place.trim(), room: room.join(',').trim() || null } } : { error: 'a place needs a name' }; }
        const when = parseWhen(text);
        if (!when) return { error: 'that date can\'t be read' };
        // With a year, the weekday is the real one.
        if (when.kind === 'date' && when.date.y !== null) { when.weekday = new Date(Date.UTC(when.date.y, when.date.m, when.date.d)).getUTCDay(); return { value: whenText(when, 0, when.time) }; }
        return { value: text };
    }

    const rawPart = (r, field) => (field === 'when' ? r.when?.text ?? null : partText(field, r.line ? r.line[field] : null));
    const replaceNote = (open, index, same, note) => {
        const spots = locateNotes(open.rec.notes, open.chat);
        open.rec.notes = open.rec.notes.filter(n => !(spots.get(n.id).at === 'here' && spots.get(n.id).index === index && same(n)));
        if (note) open.rec.notes.push(note);
    };
    const failed = error => ({ status: 'failed', error });

    function correctScene(changes, { index = null } = {}) {
        const open = sceneRecord();
        if (!open) return failed('open a chat first');
        const now = readOpen(open);
        const at = index ?? now.newest;
        const msg = open.chat[at];
        if (at === null || !msg || msg.is_user || !sceneSourceText(msg)) return failed('that message has no scene to correct');
        const fields = Object.keys(isPlainObject(changes) ? changes : {}).filter(f => SCENE_FIELDS.includes(f));
        if (!fields.length) return failed('say what to correct: when, where, weather or who');
        const values = {};
        for (const f of fields) { const v = readValue(f, changes[f]); if (v.error) return failed(v.error); values[f] = v.value; }
        const was = JSON.stringify(open.rec.notes);
        const ids = [];
        for (const f of fields) {
            const same = n => n.type === 'fix' && n.field === f;
            replaceNote(open, at, same, null);
            // The same as what shows without it: nothing to keep.
            const r = readOpen(open), entry = r.entries.find(e => e.index === at);
            const shown = f === 'when' ? (entry?.when ? { text: entry.when } : null) : entry ? entry[f] : null;
            const value = f === 'when' && values.when ? { text: values.when } : values[f];
            if (entry && samePart(f, shown, f === 'where' ? namePlace(open.rec.places, value) : value)) continue;
            const note = newNote(open.chat, at, { type: 'fix', field: f, value: values[f], wrote: rawPart(readMessage(at, msg), f) });
            open.rec.notes.push(note);
            ids.push(note.id);
        }
        if (JSON.stringify(open.rec.notes) === was) return { status: 'unchanged', index: at };
        save();
        sceneChanged(open.key);
        return { status: 'saved', index: at, ids };
    }

    function answerScene(which, choice, { days = null, when } = {}) {
        const open = sceneRecord();
        if (!open) return failed('open a chat first');
        const now = readOpen(open);
        const q = typeof which === 'number' ? now.questions[which - 1] : now.questions.find(x => x.id === which);
        if (!q) return failed('that question is no longer open');
        if (!q.choices.includes(choice)) return failed(`the answers to this question are: ${q.choices.join(', ')}`);
        if (choice === 'length' && !(typeof days === 'number' && Number.isFinite(days) && days >= 0)) return failed('say how many days passed');
        // The date is wrong: that's a correction (yours, or the date that follows from the story so far).
        if (choice === 'wrong' || choice === 'story') {
            const value = when ?? q.suggest;
            return value ? correctScene({ when: value }, { index: q.index }) : failed('say what the date should be');
        }
        const r = readMessage(q.index, open.chat[q.index]);
        const wrote = q.why === 'length' ? r.skips.vague : rawPart(r, q.why === 'return' ? 'where' : 'when');
        const note = newNote(open.chat, q.index, { type: 'answer', why: q.why, choice, ...(choice === 'length' ? { days: Math.round(days) } : {}), wrote });
        replaceNote(open, q.index, n => n.type === 'answer' && n.why === q.why, note);
        save();
        sceneChanged(open.key);
        return { status: 'saved', index: q.index, ids: [note.id] };
    }

    // Takes back one correction or answer (the newest one if you don't say which).
    function undoScene(id = null) {
        const open = sceneRecord();
        if (!open) return failed('open a chat first');
        const note = id ? open.rec.notes.find(n => n.id === id) : open.rec.notes[open.rec.notes.length - 1];
        if (!note) return failed('there is nothing to undo');
        open.rec.notes = open.rec.notes.filter(n => n !== note);
        save();
        sceneChanged(open.key);
        return { status: 'undone', id: note.id, type: note.type, index: note.index };
    }

    // ----- Changing places (0.6.4) -----
    const newId = letter => `${letter}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    // batches: lists of { type, from, to }, applied in this order.
    function addPlaceRules(open, batches) {
        const rules = batches.filter(b => b.length).flatMap(b => { const batch = newId('b'); return b.map(r => ({ id: newId('p'), batch, ...r, at: Date.now() })); });
        if (!rules.length) return { status: 'unchanged' };
        open.rec.places = [...(open.rec.places || []), ...rules];
        save();
        sceneChanged(open.key);
        return { status: 'saved', ids: rules.map(r => r.id) };
    }

    function undoPlace(id) {
        const open = sceneRecord(), rules = open?.rec.places || [];
        const i = rules.findIndex(r => r.id === id), r = rules[i];
        if (!r) return failed('there is nothing to undo');
        const hits = w => (r.to.room ? samePlace(w, r.to) : plainName(w?.place) === plainName(r.to.place));
        // Rooms that swapped names go back together.
        const swapped = new Set([r]);
        for (const a of swapped) for (const b of rules) if (b.batch === r.batch && b.from.room && (samePlace(a.to, b.from) || samePlace(b.to, a.from))) swapped.add(b);
        const next = clone(rules.filter(x => !swapped.has(x)));
        if (r.type === 'rename' && swapped.size === 1) {
            // What you changed later under the new name stays, under the old one.
            for (const x of next.slice(i)) for (const end of [x.from, x.to]) if (hits(end)) { if (r.to.room) end.room = r.from.room; else end.place = r.from.place; }
            // The AI has been told the new name and may have used it: there it still means this place.
            const used = open.chat.some((msg, n) => msg && hits(readMessage(n, msg).line?.where)) || open.rec.notes.some(n => n.type === 'fix' && n.field === 'where' && hits(n.value));
            if (used && !samePlace(r.from, r.to)) next.splice(i, 0, { ...clone(r), id: newId('p'), type: 'combine', from: r.to, to: r.from });
        }
        if (next.length) open.rec.places = next; else delete open.rec.places;
        save();
        sceneChanged(open.key);
        return { status: 'undone', id };
    }

    // ----- Story days for other extensions (0.6.5) -----
    // An extension keeps a mark for the message it counts from, never a count of its own: the days are
    // worked out again from the chat each time, so edits, swipes, deletions and answers all count.
    const SEND_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    function sentTime(value) {
        if (typeof value === 'number') return value;
        const text = String(value ?? '').trim();
        if (/^\d{12,}$/.test(text)) return Number(text);
        if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return Date.parse(text);
        const m = text.match(/^([a-z]+)\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?$/i);
        const month = m ? SEND_MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) : -1;
        if (month < 0) return NaN;
        const hour = m[7] ? (Number(m[4]) % 12) + (m[7].toLowerCase() === 'pm' ? 12 : 0) : Number(m[4]);
        return new Date(Number(m[3]), month, Number(m[2]), hour, Number(m[5]), Number(m[6] || 0)).getTime();
    }

    // Where a marked message is now. Deleted: the last message that was already there when it was sent.
    function placeOfMark(mark, chat) {
        if (!isPlainObject(mark) || !Number.isInteger(mark.index)) return -1;
        const spot = locateNotes([{ ...mark, id: 'mark' }], chat).get('mark');
        if (Number.isInteger(spot.index)) return spot.index;
        const end = chat.length - 1;
        if (spot.at === 'unsure') return Math.min(mark.index, end);
        return placeBefore(mark, chat);
    }

    // The last message that was already there when a (now deleted) marked message was sent.
    function placeBefore(mark, chat) {
        const end = chat.length - 1, sent = sentTime(mark.sent);
        if (!Number.isFinite(sent)) return Math.min(mark.index - 1, end);
        for (let i = end; i >= 0; i--) {
            const times = [chat[i]?.send_date, ...(Array.isArray(chat[i]?.swipe_info) ? chat[i].swipe_info.map(s => s?.send_date) : [])].map(sentTime).filter(Number.isFinite);
            if (times.length && Math.min(...times) <= sent) return i;
        }
        return -1;
    }

    // Chats where an extension counts days: there Core also asks how long "some time later" was when
    // the story has no date. In memory only.
    const dayCounters = new Map();
    const daysCounted = () => !!dayCounters.size && (dayCounters.get(currentChatInfo() ? chatKey(SCENE_OWNER) : null)?.size || 0) > 0;
    function countDays(id, on) {
        const key = currentChatInfo() ? chatKey(SCENE_OWNER) : null;
        if (!key || !id) return;
        const ids = dayCounters.get(key) || new Set();
        if (ids.has(id) === !!on) return;
        if (on) ids.add(id); else ids.delete(id);
        dayCounters.set(key, ids);
        sceneChanged(key);
    }

    const DAY_QUESTIONS = ['jump', 'backwards', 'disagree', 'unclear', 'length'];
    // fresh: a marked message that shows a version written after the mark counts as new, days and all.
    function daysSince(mark, { fresh = false } = {}) {
        const open = sceneRecord();
        if (!open) return null;
        let index = placeOfMark(mark, open.chat);
        if (fresh && locateNotes([{ ...mark, id: 'mark' }], open.chat).get('mark').at === 'resting' && sentTime(open.chat[index]?.send_date) > sentTime(mark.sent)) index--;
        const now = readOpen(open), then = computeScene(open.chat.slice(0, index + 1), open.rec);
        const days = Math.max(0, now.passed - then.passed);
        // Hours need a time of day at both ends. A story that only ever gives times ("11 PM", then "6 AM") has passed midnight.
        let minutes = now.time === null || then.time === null ? null : days * DAY_MIN + now.time - then.time;
        if (minutes < 0) minutes = !days && now.onlyTime ? minutes + DAY_MIN : 0;
        return {
            index, days, minutes, from: then.time, time: now.time,
            waiting: now.questions.filter(q => q.index > index && DAY_QUESTIONS.includes(q.why)).map(q => ({ id: q.id, index: q.index, why: q.why }))
        };
    }

    // ----- What a branch starts with (A7, 0.6.7) -----
    // For any extension that keeps details per chat. Each save remembers the newest message at that
    // moment, in the extension's own record: saves = [{ mark, at, details }], oldest first. A branch then
    // gets the details as they were at the message it was branched from. Details from before this existed
    // have no message (mark: null): they are copied as they are, with check: true, so the extension can ask
    // the user to look at them. "known" is the newest message when they were first noticed; "marks" are
    // messages that parts of them need (Pregnancy: where tracking started). Nothing here knows what the
    // details are, so new fields and other extensions need no change.
    const MAX_SAVES = 100;

    const sameOrder = v => (Array.isArray(v) ? v.map(sameOrder) : isPlainObject(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sameOrder(v[k])])) : v);
    const sameDetails = (a, b) => JSON.stringify(sameOrder(a)) === JSON.stringify(sameOrder(b));

    function openMessages() {
        const chat = currentChatInfo() ? ctx()?.chat : null;
        return Array.isArray(chat) && chat.length ? chat : null;
    }

    // Where a save's message is in this chat: its place, -1 (from before the first message), or null (not
    // here). Stricter than locateNotes: in a branch, a later message with the same words isn't this one.
    // own: the chat the save was made in, where a message can also have grown (Continue).
    function placeInChat(mark, chat, own = false) {
        if (!isPlainObject(mark) || !Number.isInteger(mark.index)) return null;
        if (mark.index < 0) return -1;
        if (!mark.mark) return mark.index < chat.length ? mark.index : null;
        const same = msg => [msg.mes, ...(Array.isArray(msg.swipes) ? msg.swipes : [])].some(text => textMark(String(text ?? '')) === mark.mark);
        const times = msg => [msg.send_date, ...(Array.isArray(msg.swipe_info) ? msg.swipe_info.map(s => s?.send_date) : [])].map(v => String(v ?? ''));
        const exact = /^\d{12,}$|T.*\.\d+/.test(mark.sent); // old send dates only have minutes
        const found = chat.map((msg, index) => ({ msg, index })).filter(({ msg, index }) => msg
            && (mark.sent ? times(msg).includes(mark.sent) && (exact || index === mark.index || same(msg)) : same(msg)));
        const spot = found.find(f => f.index === mark.index && same(f.msg)) || found.find(f => same(f.msg)) || found.find(f => f.index === mark.index) || found[0];
        if (spot) return spot.index;
        const there = own ? chat[mark.index] : null;
        return there && (same(there) || textMark(String(there.mes ?? '').slice(0, mark.len)) === mark.mark) ? mark.index : null;
    }

    // The new list of saves after a change. before/after: the details, without anything worked out.
    function rememberSave(saves, before, after, { marks = null, isEmpty = () => false } = {}) {
        const list = Array.isArray(saves) ? [...saves] : [], chat = openMessages();
        if (!chat) return list;
        keepSavesInStep(list);
        const newest = messageStamp(chat, chat.length - 1), at = Date.now();
        if (before && !isEmpty(before) && (!list.length || !sameDetails(list[list.length - 1].details, before))) {
            list.push({ mark: null, known: newest, ...(marks ? { marks: clone(marks) } : {}), at, details: clone(before) });
        }
        const last = list[list.length - 1];
        if (last ? sameDetails(last.details, after) : isEmpty(after)) return list;
        if (last?.mark && placeInChat(last.mark, chat, true) === newest.index) list.pop();
        list.push({ mark: newest, at, details: clone(after) });
        while (list.length > MAX_SAVES) list.splice(1, 1);
        return list;
    }

    // While the chat the saves belong to is open: a deleted message's save moves to the message before it,
    // so in a branch a message that isn't there always means "after the branch". True if anything changed.
    function keepSavesInStep(saves) {
        const chat = openMessages();
        if (!chat || !Array.isArray(saves)) return false;
        let changed = false;
        const step = (holder, field) => {
            const mark = holder[field];
            if (!isPlainObject(mark) || mark.index < 0) return;
            const index = placeInChat(mark, chat, true), msg = chat[index];
            const before = index === null ? placeBefore(mark, chat) : index;
            const shown = msg && (String(msg.send_date ?? '') === mark.sent || textMark(String(msg.mes ?? '').slice(0, mark.len)) === mark.mark);
            const next = before < 0 ? { index: -1 } : index === null || shown ? messageStamp(chat, before) : { ...mark, index };
            if (sameDetails(next, mark)) return;
            holder[field] = next;
            changed = true;
        };
        for (const s of saves) { step(s, 'mark'); step(s, 'known'); for (const name of Object.keys(s.marks || {})) step(s.marks, name); }
        return changed;
    }

    // What the open chat, a branch, starts with: { details, saves, check }, or details: null for nothing.
    // saves: the original chat's. without(details, name): the details without the part that needs the
    // message marks[name], which this branch doesn't have. until: leave out saves made after this time.
    function pickSave(saves, { until = Infinity, without = d => d, isEmpty = () => false } = {}) {
        const none = { details: null, saves: [], check: false }, chat = openMessages();
        if (!chat || !Array.isArray(saves)) return none;
        const here = mark => placeInChat(mark, chat) !== null;
        const kept = clone(saves.filter((s, i) => (s.mark ? s.at <= until && here(s.mark) : i === 0 || here(s.known))));
        const save = kept[kept.length - 1];
        if (!save) return none;
        if (!save.mark) {
            for (const [name, mark] of Object.entries(save.marks || {})) if (mark && !here(mark)) save.details = without(save.details, name);
            if (isEmpty(save.details)) return none;
            if (!here(save.known)) { save.check = true; save.known = messageStamp(chat, chat.length - 1); }
            // Kept while their message is here: a branch of this branch may be from before it.
            if (save.marks) save.marks = Object.fromEntries(Object.entries(save.marks).map(([name, mark]) => [name, mark && here(mark) ? mark : null]));
        }
        return { details: clone(save.details), saves: kept, check: !!save.check };
    }

    // A pop-up when a branch gets copied details to check (0.6.8): one for all extensions together, only
    // when the copy is made, so once per branch.
    let copied = null;
    function tellCopied(name) {
        const key = publicChatInfo()?.key;
        if (!key || !name) return;
        if (copied?.key !== key) copied = { key, names: [] };
        if (!copied.names.includes(name)) copied.names.push(name);
        clearTimeout(copied.timer);
        const mine = copied;
        mine.timer = setTimeout(() => {
            if (copied === mine) copied = null;
            if (publicChatInfo()?.key !== key) return;
            const names = [...mine.names].sort((a, b) => b.localeCompare(a)); // Pregnancy, then Family
            const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
            globalThis.toastr?.info?.(`${list} details were copied from the original chat. Open ${names.length > 1 ? 'them' : `Neon ${names[0]}`} to check.`, 'New branch', { timeOut: 12000, closeButton: true });
        }, 400);
    }

    const branches = Object.freeze({
        remember: rememberSave,
        tellCopied,
        keepInStep: keepSavesInStep,
        pick: pickSave,
        // Is this message (scene.mark) in the open chat?
        has(mark) { const chat = openMessages(); return !!chat && placeInChat(mark, chat) !== null; },
        needsCheck: saves => Array.isArray(saves) && saves.some(s => s?.check),
        checked(saves) { for (const s of saves || []) delete s.check; }
    });

    const noteText = n => (n.type === 'fix' ? `${{ when: 'When', where: 'Where', weather: 'Weather', who: "Who's there" }[n.field]}: ${partText(n.field, n.field === 'when' && n.value ? { text: n.value } : n.value) || 'not set'}  (the AI wrote: ${n.wrote || '-'})`
        : `Answer: ${answerText(n)}`);
    const answerText = n => (n.choice === 'length' ? `${n.days} day${n.days === 1 ? '' : 's'} passed` : { passed: 'the time passed', flashback: "it's a flashback", right: 'the date is right', date: 'the date is right', yes: 'yes, the story went back there', no: 'no, keep my correction', shift: 'keep my correction going' }[n.choice]);

    const scene = Object.freeze({
        // The open chat's scene, or null when no chat is open.
        read() {
            const open = sceneRecord();
            if (!open) return null;
            const { noteStatus, replies, passed, time, onlyTime, ...out } = readOpen(open);
            return clone({ key: open.key, ...out });
        },
        // Correct what a reply says: { when, where, weather, who }, each in words ("Place, Room"; names
        // with commas); null or "-" means not set. The newest reply, or { index }.
        correct: correctScene,
        // answer(question id or its number in the report, choice, { days, when }).
        answer: answerScene,
        undo: undoScene,
        // For an extension that counts story days (0.6.5). mark(index): a mark for that message, to keep.
        // placeOf(mark): where that message is now (-1: before the first). since(mark, { fresh }): { index, days,
        // waiting }, the days since that message and the questions whose days aren't counted yet; since 0.6.13 also
        // { minutes, from, time }: the minutes since it, its time of day and the time of day now (null: not given).
        // count(id, on): this extension counts days in the open chat. open(): Core's panel, Scene tab.
        mark(index) {
            const chat = currentChatInfo() ? ctx()?.chat : null;
            return Array.isArray(chat) && chat[index] ? messageStamp(chat, index) : null;
        },
        placeOf(mark) {
            const chat = currentChatInfo() ? ctx()?.chat : null;
            return Array.isArray(chat) ? placeOfMark(mark, chat) : -1;
        },
        since: daysSince,
        // dateIn(days): the story's date that many days from now ("Nov 22"), or null when the story gives none (0.6.14).
        dateIn(days) {
            const when = scene.read()?.scene.when, now = when && !when.flashback ? parseWhen(when.text) : null;
            if (now?.kind !== 'date') return null;
            const to = datePlus({ ...now.date, y: now.date.y ?? 2001 }, Math.round(Number(days) || 0));
            return `${MONTH_NAMES[to.m]} ${to.d}`;
        },
        count: countDays,
        open: () => openPanel('scene'),
        // Your corrections and answers in this chat, oldest first, with where each one stands.
        notes() {
            const open = sceneRecord();
            if (!open) return [];
            const { noteStatus } = readOpen(open);
            return open.rec.notes.map(n => clone({ id: n.id, type: n.type, field: n.field, why: n.why, choice: n.choice, days: n.days, value: n.value, wrote: n.wrote, ...noteStatus[n.id], text: noteText(n) }));
        },
        // The same in plain words, for the browser console.
        report() {
            const r = scene.read();
            if (!r) return 'Open a chat first.';
            const s = r.scene, src = { 'scene-line': 'scene line', 'hearts-bar': 'old hearts bar', correction: 'correction' };
            const mine = f => (s.corrected[f] ? `  (your correction; the AI wrote: ${s.corrected[f].wrote || '-'})` : '');
            const where = w => partText('where', w) || 'not set';
            const why = {
                jump: q => `${q.from.text} → ${q.to}: ${q.gap} days, and the story doesn't mention it. Answers: passed, wrong, flashback`,
                backwards: q => `${q.from ? `${q.from.text} → ` : ''}${q.to}: the date went backwards. Answers: right, wrong, flashback`,
                disagree: q => `${q.from.text} → ${q.to}: ${q.gap} days, but the story says about ${q.stated}. Answers: date, story, or length with days`,
                unclear: q => `${q.from.text} → ${q.to}: how many days passed? Answer: length with days`,
                length: q => `"${q.said[0]}": how many days was that? Answer: length with days`,
                return: q => `did the story go back to ${q.place}? Answers: yes, no`,
                follow: q => `is ${q.to} right, or should it be ${q.suggest} (from your correction)? Answers: right, shift`
            };
            const from = [r.entries.filter(e => e.source === 'scene-line').length, r.entries.filter(e => e.source === 'hearts-bar').length];
            const notes = scene.notes();
            const stands = { used: '', resting: '  [resting: another swipe is showing]', edited: '  [your edit of the message counts instead]', gone: '  [its message is gone]', unsure: '  [its message can\'t be found]', here: '  [no longer needed]' };
            return [
                `NEON CORE ${VERSION}: THE SCENE NOW`,
                `When: ${s.when ? `${s.when.text}  (from the ${src[s.when.source]} in message #${s.when.index}${s.when.moved ? `, moved on ${s.when.moved} day${s.when.moved === 1 ? '' : 's'}` : ''}${s.when.flashback ? ', a flashback' : ''}${s.when.lastKnown ? ', last known' : ''})` : 'not set'}${mine('when')}`,
                `Where: ${where(s.where)}${mine('where')}`, `Weather: ${s.weather || 'not set'}${mine('weather')}`, `Who's there: ${s.who.length ? s.who.join(', ') : 'not set'}${mine('who')}`,
                ...(s.lastKnown ? [`(place, weather and people: last known, from message #${s.index})`] : []),
                `Story days counted: ${r.clock.day === null ? 'not started' : `${r.clock.days} (story day ${r.clock.day})`}`,
                `Read from: ${from[0]} scene line${from[0] === 1 ? '' : 's'}, ${from[1]} old hearts bar${from[1] === 1 ? '' : 's'}`,
                `Questions for you: ${r.questions.length || 'none'}`,
                ...r.questions.map((q, i) => `  ${i + 1}. message #${q.index}: ${why[q.why](q)}`),
                ...(r.older ? [`(${r.older} from before Core kept this chat's clock, not asked)`] : []),
                `Your corrections and answers: ${notes.length || 'none'}`,
                ...notes.map(n => `  message #${n.index}: ${n.text}${stands[n.status]}`),
                'Last replies:',
                ...r.entries.slice(-10).map(e => `  #${e.index}  story day ${e.day + 1}${e.flashback ? ' (flashback)' : ''}  |  ${e.when || '-'}  |  ${where(e.where)}  |  ${e.weather || '-'}  |  ${e.who.join(', ') || '-'}${e.fixed ? '  *corrected' : ''}`)
            ].join('\n');
        }
    });

    registerChatStore(SCENE_OWNER, {
        label: 'Neon Core (scene)',
        getStore: () => sceneStore(false),
        onRestore: key => sceneChanged(key)
    });

    // ----- The scene bar in the chat (0.6.2) -----
    // Display only: a row under each AI reply's hearts bar with the date and time, and on the newest
    // reply the place, weather and who's there (each with its own switch). Drawn into the page after
    // SillyTavern has drawn the message; the chat file is never touched. The LITE regex's own scene bar,
    // or the plain scene line without that regex, makes room for it. A hearts bar from an older preset
    // that has its own date stays as it is; a date you corrected there shows in the same spot.
    const BAR_PARTS = { where: 'Place', weather: 'Weather', who: "Who's there" };
    const barShows = part => getRoot(false)?.sceneBar?.[part] !== false;
    function setBarShows(part, on) {
        const root = getRoot(true);
        if (!root || !BAR_PARTS[part]) return;
        if (!isPlainObject(root.sceneBar)) root.sceneBar = {};
        root.sceneBar[part] = !!on;
        save();
        drawScenesSoon();
    }

    // The icon that fits the weather's words; a plain thermometer when none does.
    function weatherIcon(weather, when) {
        const w = String(weather || '').toLowerCase()
            .replace(/\b(?:no|not|without|after|before)\s+(?:any\s+|more\s+|the\s+|a\s+)?[a-z]+/g, ' ')
            .replace(/\b[a-z]+\s+(?:has\s+|have\s+)?(?:stopped|ended|passed|let\s+up)\b/g, ' ');
        const has = re => re.test(w);
        if (has(/snow|blizzard|sleet|\bhail|flurr|ice storm/)) return 'fa-snowflake';
        if (has(/thunder|lightning|storm|hurricane|typhoon/) && !has(/(?:sand|dust|wind)\s?storm/)) return 'fa-cloud-bolt';
        if (has(/\brain(?!bow)|drizzl|shower|downpour|pouring/)) return 'fa-cloud-rain';
        if (has(/\bfog|\bmist|\bhaz[ey]|smog/)) return 'fa-smog';
        if (has(/part(?:ly|ially)|mostly (?:sunny|clear)|scattered|(?:some|few|light|passing) clouds|sun\w*\W+(?:and|with|through|behind)\W+(?:\w+\W+)?cloud/)) return 'fa-cloud-sun';
        if (has(/\bcloud(?!less)|overcast|\bgr[ae]y\b/)) return 'fa-cloud';
        if (has(/\bsun(?:ny|shine|lit|light)?\b/)) return 'fa-sun';
        if (has(/\bclear\b|cloudless|\bfair\b|moonl|moonlit|starry|\bstars\b/)) {
            const time = parseWhen(when)?.time ?? null;
            const night = /night|moon|starry|\bstars\b/.test(w) || (time === null ? /\bnight\b|midnight/i.test(when || '') : time >= 20 * 60 || time < 6 * 60);
            return night ? 'fa-moon' : 'fa-sun';
        }
        if (has(/\bwind|breez|\bgust|\bgale|sand\s?storm|dust\s?storm/)) return 'fa-wind';
        return 'fa-temperature-half';
    }

    // One reply's row, or null when it gets none.
    function sceneRow(reply, scene, newest) {
        if (reply.ownDate) return null;
        if (!reply.line && !reply.touched && !(reply.when ? newest || reply.lineSeen : newest && reply.bar)) return null;
        const row = { when: reply.when, lastKnown: !!reply.when && !reply.known, extras: [] };
        if (newest) {
            const add = (part, icon, text) => { if (text && barShows(part)) row.extras.push({ part, icon, text }); };
            add('where', 'fa-location-dot', partText('where', scene.where));
            add('weather', weatherIcon(scene.weather, reply.when), scene.weather);
            add('who', 'fa-users', partText('who', scene.who));
        }
        return row;
    }

    const sceneRowHtml = row => (row.when ? `<span class="neon-core-scene-when">${escapeHtml(row.when)}</span>` : '<span class="neon-core-scene-note">Date not set</span>')
        + (row.lastKnown ? ' <span class="neon-core-scene-note">last known</span>' : '')
        + row.extras.map(x => ` <span class="neon-core-scene-part" title="${escapeHtml(BAR_PARTS[x.part])}"><span class="fa-solid ${x.icon}" aria-hidden="true"></span> ${escapeHtml(x.text)}</span>`).join('');

    const lastOf = (el, sel) => { const all = [...(el.querySelectorAll?.(sel) || [])]; return all[all.length - 1] || null; };

    // The plain scene line, when no regex draws it: its words leave the page (never the chat file).
    function hidePlainSceneLine(textEl) {
        const nodes = [];
        let text = '';
        const walk = n => { for (const c of [...n.childNodes]) {
            if (c.nodeType === 3) { nodes.push({ node: c, at: text.length }); text += c.nodeValue; }
            else if (c.nodeType !== 1 || /^(?:STYLE|SCRIPT)$/.test(c.tagName)) continue;
            else if (c.tagName === 'BR') text += '\n';
            else { const block = /^(?:P|DIV|LI|UL|OL|BLOCKQUOTE)$/.test(c.tagName); if (block) text += '\n'; walk(c); if (block) text += '\n'; }
        } };
        walk(textEl);
        const m = [...text.matchAll(/^[ \t]*(\[[ \t]*Scene[ \t]*\|[^\]\n]*\]?)[ \t]*$/gim)].pop();
        if (!m) return;
        const from = m.index, to = m.index + m[0].length;
        let holder = null;
        for (const { node, at } of nodes) {
            const a = Math.max(from - at, 0), b = Math.min(to - at, node.nodeValue.length);
            if (a >= b) continue;
            holder = holder || node.parentNode;
            node.nodeValue = node.nodeValue.slice(0, a) + node.nodeValue.slice(b);
        }
        // The line break before it, and a paragraph that held nothing else.
        while (holder && holder !== textEl && holder.parentNode !== textEl) holder = holder.parentNode;
        if (!holder) return;
        for (let last = holder.childNodes[holder.childNodes.length - 1]; last; last = holder.childNodes[holder.childNodes.length - 1]) {
            if (last.nodeType === 3 ? last.nodeValue.trim() : last.tagName !== 'BR') break;
            last.remove();
        }
        if (holder !== textEl && !holder.childNodes.length) holder.remove();
    }

    // A date you corrected on an older hearts bar shows in its place; Undo brings the AI's back.
    function drawOldBarDate(textEl, reply) {
        const el = lastOf(textEl, '.custom-aff-time, .aff-time');
        if (!el) return;
        const was = el.getAttribute('data-neon-core-was');
        if (reply.fixedWhen) {
            if (was === null) el.setAttribute('data-neon-core-was', el.textContent);
            if (el.textContent !== (reply.when || '')) el.textContent = reply.when || '';
        } else if (was !== null) { el.textContent = was; el.removeAttribute('data-neon-core-was'); }
    }

    function drawSceneRow(textEl, reply, scene, newest) {
        // Being edited, or still being written.
        if (textEl.querySelector('.edit_textarea, #curEditTextarea')) return;
        const row = sceneRow(reply, scene, newest);
        const drawn = lastOf(textEl, '.neon-core-scene');
        if (!row) { drawn?.remove(); if (reply.ownDate) drawOldBarDate(textEl, reply); return; }
        const html = sceneRowHtml(row);
        if (drawn) { if (drawn.getAttribute('data-neon-core-row') !== html) { drawn.innerHTML = html; drawn.setAttribute('data-neon-core-row', html); } return; }
        const el = document.createElement('div');
        el.className = 'neon-core-scene';
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.setAttribute('title', 'Open Neon Core');
        el.innerHTML = html;
        el.setAttribute('data-neon-core-row', html);
        const affTime = lastOf(textEl, '.custom-aff-time, .aff-time');
        const bar = affTime && affTime.parentNode !== textEl ? affTime.parentNode : null;
        const own = lastOf(textEl, '.custom-neon-scene-line, .neon-scene-line');
        if (!own && reply.line) hidePlainSceneLine(textEl);
        if (bar) {
            affTime.classList.add('neon-core-hidden'); // one date per reply
            own?.classList.add('neon-core-hidden');
            bar.classList.add('neon-core-scene-bar');
            bar.appendChild(el);
        } else if (own) {
            own.classList.add('neon-core-scene-alone');
            own.textContent = '';
            own.appendChild(el);
        } else {
            const box = document.createElement('div');
            box.className = 'neon-core-scene-alone';
            box.appendChild(el);
            textEl.appendChild(box);
        }
    }

    function drawScenes() {
        const boxes = document.querySelectorAll?.('#chat .mes[mesid] .mes_text');
        if (!boxes?.length) return;
        const open = sceneRecord();
        if (!open) return;
        const { replies, scene } = readOpen(open);
        const byIndex = new Map(replies.map(r => [r.index, r]));
        // The newest reply stays the newest while another version of it is being written.
        let newest = open.chat.length - 1;
        while (newest >= 0 && !isReply(open.chat[newest])) newest--;
        for (const textEl of boxes) {
            const index = Number(textEl.closest('.mes')?.getAttribute('mesid'));
            const reply = byIndex.get(index);
            if (reply) drawSceneRow(textEl, reply, scene, index === newest);
        }
    }

    // Once per turn of the event loop, after SillyTavern has put the message on the page.
    let drawingSoon = false;
    function drawScenesSoon() {
        if (drawingSoon || typeof setTimeout !== 'function') return;
        drawingSoon = true;
        setTimeout(() => {
            drawingSoon = false;
            try { drawScenes(); } catch (error) { console.warn('[Neon Core] The scene bar could not be drawn', error); }
            refreshPanel();
        }, 0);
    }

    // ----- Showing the AI the corrected scene (0.6.2) -----
    // SillyTavern hands over its own copy of the messages just before it sends them (manifest:
    // generate_interceptor). Only that copy is changed: where you corrected a part, the scene line (or an
    // older hearts bar's date) says yours. Without corrections nothing is touched.
    const APPEND_WITHIN = 8; // a scene line the AI forgot and you filled in: only among the newest messages, as the strip regex does
    function correctedText(mes, reply, fixed) {
        let text = String(mes ?? '');
        const part = f => (f === 'when' ? reply.when : partText(f, reply.scene[f])) || '-';
        const lines = [...text.matchAll(SCENE_LINE)];
        const line = lines[lines.length - 1];
        if (line) {
            const [when = '', where = '', weather = '', ...who] = line[1].split('|').map(p => p.trim());
            const parts = { when, where, weather, who: who.join(', ') };
            for (const f of SCENE_FIELDS) if (fixed[f]) parts[f] = part(f);
            const start = line.index + line[0].indexOf('['), end = line.index + line[0].lastIndexOf(line[1]) + line[1].length + line[2].length;
            text = `${text.slice(0, start)}[Scene | ${SCENE_FIELDS.map(f => parts[f] || '-').join(' | ')}]${text.slice(end)}`;
        }
        if (fixed.when) {
            const date = parseHeartsBarWhen(text);
            const bars = date ? [...text.matchAll(AFF_TAG), ...text.matchAll(AFF_BARE)] : [];
            const bar = bars[bars.length - 1];
            const at = bar ? bar[0].lastIndexOf(date) : -1;
            if (at >= 0) {
                const before = bar[0].slice(0, at), after = bar[0].slice(at + date.length);
                text = text.slice(0, bar.index) + (reply.when ? before + reply.when + after : before.replace(/\s*\|[\s[{]*$/, '') + after.replace(/^[\]}]+/, '')) + text.slice(bar.index + bar[0].length);
            }
        }
        return text;
    }

    function correctPromptCopy(copies, type) {
        if (!Array.isArray(copies) || !copies.length) return;
        const key = currentChatInfo() ? chatKey() : null;
        const saved = key ? sceneStore(false)?.chats?.[key] : null;
        if (!saved?.notes?.length && !saved?.places?.length) return;
        const open = sceneRecord();
        if (!open) return;
        const fixedAt = new Map(readOpen(open).replies.filter(r => r.touched || r.renamed).map(r => [r.index, r]));
        if (!fixedAt.size) return;
        // SillyTavern's copies are in the chat's order, without the messages it leaves out.
        const same = (a, b) => a.is_user === b.is_user && a.name === b.name && a.send_date === b.send_date && !!a.is_system === !!b.is_system && a.extra === b.extra && a.swipes === b.swipes;
        let at = 0;
        copies.forEach((copy, i) => {
            let k = at;
            while (k < open.chat.length && !same(open.chat[k], copy)) k++;
            if (k >= open.chat.length) return;
            at = k + 1;
            const reply = fixedAt.get(k);
            // Continue: SillyTavern puts this copy's words back into the chat, so it stays as written.
            if (!reply || copy === open.chat[k] || (type === 'continue' && i === copies.length - 1)) return;
            let mes = correctedText(copy.mes, reply, reply.renamed ? { ...reply.fixed, where: true } : reply.fixed);
            if (reply.touched && !reply.line && !reply.ownDate && copies.length - i <= APPEND_WITHIN) {
                mes = `${mes}\n[Scene | ${[reply.when, partText('where', reply.scene.where), reply.scene.weather, partText('who', reply.scene.who)].map(p => p || '-').join(' | ')}]`;
            }
            copy.mes = mes;
        });
    }
    // SL1 (0.6.11): when the newest reply has no scene line, the AI is reminded right before it writes the
    // next one. Older replies without the line teach it to leave it out. Prompt only, worked out again for
    // every reply, and only while the preset's Scene Line section is on. SillyTavern gathers the prompts
    // after calling this, and has already left out the reply a new swipe replaces.
    const REMINDER_KEY = 'neon-core-scene-reminder';
    const REMINDER = 'REMINDER: the last reply left out its scene line. End this reply with one, exactly as the NEON SCENE LINE section describes, after everything else and as the very last line: [Scene | when | where | weather | who]';
    const wantsSceneLine = () => !!activePromptSetup()?.order.some(e => e?.identifier === 'neon-v2-scene-line' && e.enabled);
    function remindSceneLine(copies, type) {
        const last = ['quiet', 'impersonate', 'continue'].includes(type) ? null : [...copies].reverse().find(m => m && !m.is_user && !m.is_system);
        const needed = last && wantsSceneLine() && !parseSceneLine(String(last.mes || ''));
        ctx()?.setExtensionPrompt?.(REMINDER_KEY, needed ? REMINDER : '', 1, 0, false, 0);
    }

    globalThis.neonCoreSceneInterceptor = (copies, _size, _abort, type) => {
        // First, because the corrections below may add a line to the AI's copy.
        try { remindSceneLine(copies, type); } catch (error) { console.warn('[Neon Core] The scene line reminder was left out this time', error); }
        try { correctPromptCopy(copies, type); } catch (error) { console.warn('[Neon Core] The AI gets the scene as written this time', error); }
    };

    function bindSceneEvents() {
        const context = ctx();
        const es = context?.eventSource;
        const et = context?.eventTypes || context?.event_types || {};
        if (!es?.on) return;
        const quietly = fn => () => { try { fn(); } catch (error) { console.warn('[Neon Core] The scene could not be read', error); } };
        // Opening a chat notes where asking starts (once per chat).
        for (const type of ['CHAT_CHANGED', 'CHAT_LOADED']) if (et[type]) es.on(et[type], () => setTimeout(quietly(sceneRecord), 0));
        if (et.MESSAGE_EDITED) es.on(et.MESSAGE_EDITED, quietly(sceneRecord));
        for (const type of ['MESSAGE_DELETED', 'MESSAGE_SWIPE_DELETED']) if (et[type]) es.on(et[type], quietly(dropDeletedNotes));
        // The scene bar: whenever SillyTavern has put messages on the page again. (MESSAGE_EDITED is too
        // early: the message is filled again after it; MESSAGE_UPDATED follows.)
        for (const type of ['CHAT_CHANGED', 'CHAT_LOADED', 'MORE_MESSAGES_LOADED', 'CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_SWIPE_DELETED', 'GENERATION_ENDED']) if (et[type]) es.on(et[type], drawScenesSoon);
        globalThis.addEventListener?.(SCENE_EVENT, drawScenesSoon);
    }
    try { bindSceneEvents(); }
    catch (error) { console.warn('[Neon Core] The scene could not listen for chat changes', error); }

    // ===== Who knows what (L8, 0.7.0) =====
    // What each person in the story has seen, heard, read or been told. It was Neon Digital's; Digital
    // hands its facts over once per chat (its "l8" step) and reads them from here when it generates texts.
    // Record (neonCore.modules.knowledge.chats[key]): { version, people: { [personId]: { name, facts } }, read }.
    // - A fact: { id, text, from: [{ m, type }], at }. `m` marks one version of one chat message (its words,
    //   never its place), so a fact is only there while that version shows: it goes with a swipe, an edit or a
    //   deleted message, comes back when you swipe back, and a branch shows only what its messages say.
    //   No `from`: the AI didn't say which message it was, so nothing takes the fact away.
    // - Yours (F10, 0.7.1): `by: 'you'` = you added it (no `from`, so it stays); `was` = the words it had
    //   before you edited it; `removed` = when you removed it. The last two keep Find new facts from adding
    //   it again. Deleted permanently, nothing of it is kept.
    // - `read` has the marks of the messages Find new facts has read.
    // - People are Core's (L6): two people made one share their facts, because IDs are followed when read.
    // Finding facts asks the AI only when you press the button. The AI writing the story isn't told any of it.
    const KNOW_MODULE = 'knowledge';
    const KNOW_OWNER = 'neon_core_knowledge';
    const KNOW_EVENT = 'neon-core-knowledge-changed';
    const FIRST_READ = 30, LATER_READ = 12; // messages per press
    const FACTS_SHOWN = 5;
    const SAW = { witnessed: 'Saw it', told: 'Was told', digital: 'Read it in a text', inferred: 'Worked it out' };
    const finding = new Set(); // chats being read now

    function knowledgeStore(create) {
        const bucket = moduleBucket(KNOW_MODULE, create);
        return bucket && isPlainObject(bucket.chats) ? bucket : null;
    }

    // The chat's record, or null when nothing is saved for it. A branch starts with a copy of its parent's.
    function knowledgeRecord({ key = null, create = false } = {}) {
        const open = currentChatInfo() ? (knowledgeStore(create), chatKey(KNOW_OWNER)) : null;
        const at = key || open, store = knowledgeStore(create);
        if (!at || !store) return null;
        if (!isPlainObject(store.chats[at])) {
            const parent = at === open ? branchParent() : null;
            const from = parent && isPlainObject(store.chats[parent.key]) ? parent.key : null;
            if (!from && !create) return null;
            store.chats[at] = from ? { ...clone(store.chats[from]), inheritedFrom: from } : { version: 1, people: {}, read: {}, createdAt: Date.now() };
            delete store.chats[at].neonK1From;
            delete store.chats[at].neonMigrations;
            save();
        }
        const rec = store.chats[at];
        if (!isPlainObject(rec.people)) rec.people = {};
        if (!isPlainObject(rec.read)) rec.read = {};
        return { key: at, rec };
    }

    // SillyTavern leaves the previous words in place while a new swipe is being written: not its words.
    const shownWords = msg => (!msg || (Array.isArray(msg.swipes) && msg.swipes.length && msg.swipe_id >= msg.swipes.length) ? '' : String(msg.mes ?? ''));
    // Short messages ("Yes.") are often written twice, so their time counts too.
    const versionMark = (text, sent) => `${textMark(text.length < 60 ? `${text}|${sent ?? ''}` : text)}.${text.length.toString(36)}`;
    const versionOf = msg => { const text = shownWords(msg); return text.trim() ? versionMark(text, msg.send_date) : null; };
    const isStoryMessage = msg => !!msg && !(msg.is_system && msg.extra?.type && msg.extra.type !== 'narrator') && !!shownWords(msg).trim();
    // Working a mark out reads the whole message, so it is kept while the message object says the same.
    const versionCache = new WeakMap();
    function markOfMessage(msg) {
        if (!isStoryMessage(msg)) return null;
        const words = shownWords(msg), had = versionCache.get(msg);
        if (had && had.words === words && had.sent === msg.send_date) return had.mark;
        const mark = versionOf(msg);
        versionCache.set(msg, { words, sent: msg.send_date, mark });
        return mark;
    }
    function markedMessages(chat = ctx()?.chat) {
        const at = new Map();
        (Array.isArray(chat) ? chat : []).forEach((msg, i) => { const m = markOfMessage(msg); if (m) at.set(m, i); });
        return at;
    }

    // Everyone who knows something in the open chat, with the facts that are there now, oldest first.
    // removed: also the ones you removed (each with `removed`).
    function whoKnows({ removed = false } = {}) {
        const open = knowledgeRecord(), list = openPeople()?.list;
        if (!open || !list) return [];
        const at = markedMessages(), byId = new Map();
        for (const [id, p] of Object.entries(open.rec.people)) {
            const person = resolveIn(list, id), key = person?.id || id;
            const mine = byId.get(key) || { id: key, name: person?.name || p.name || id, person, facts: [] };
            for (const f of Array.isArray(p.facts) ? p.facts : []) {
                const from = (f.from || []).filter(x => at.has(x.m)).map(x => ({ index: at.get(x.m), type: x.type || null })).sort((a, b) => b.index - a.index);
                if ((f.from?.length && !from.length) || (f.removed && !removed)) continue;
                if (mine.facts.some(x => !x.removed === !f.removed && plainName(x.text) === plainName(f.text))) continue; // two people made one
                mine.facts.push({ id: f.id, text: f.text, from, at: f.at || 0, ...(f.by ? { by: f.by } : {}), ...(f.was?.length ? { edited: true } : {}), ...(f.removed ? { removed: f.removed } : {}) });
            }
            byId.set(key, mine);
        }
        const place = f => (f.from.length ? f.from[0].index : Infinity);
        const cards = new Set(openChatCards().map(c => c.avatar)), rank = { BOT: 0, YOU: 1, NPC: 2 };
        return [...byId.values()].filter(p => p.facts.length).map(({ person, ...p }) => ({
            ...p, tag: person && isPersonaPerson(person) ? 'YOU' : person?.link?.type === 'card' && cards.has(person.link.avatar) ? 'BOT' : 'NPC',
            facts: p.facts.sort((a, b) => (place(a) === place(b) ? a.at - b.at : place(a) < place(b) ? -1 : 1))
        })).sort((a, b) => rank[a.tag] - rank[b.tag] || a.name.localeCompare(b.name));
    }

    function unreadMessages(chat = ctx()?.chat) {
        const read = knowledgeRecord()?.rec.read || {};
        return (Array.isArray(chat) ? chat : []).map((msg, index) => ({ msg, index, mark: markOfMessage(msg) })).filter(x => x.mark && !read[x.mark]);
    }

    // Every saved fact of a person, also under the people made one with them.
    function factsAbout(rec, id, list) {
        return Object.entries(rec.people).filter(([x, p]) => (x === id || (list && resolveIn(list, x)?.id === id)) && Array.isArray(p.facts)).flatMap(([, p]) => p.facts);
    }
    const factWords = text => String(text ?? '').trim().replace(/\s+/g, ' ');
    const sameWords = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
    // The fact with that ID or those words; one that is there before one you edited or removed.
    const findFact = (facts, { id = null, words }) => (id && facts.find(f => f.id === id)) || facts.find(f => !f.removed && sameWords(f.text, words))
        || facts.find(f => sameWords(f.text, words) || f.was?.some(w => sameWords(w, words)));

    // Adds a fact, or notes that another message says it too. True when the person didn't know it yet.
    // One you removed or edited stays as you left it.
    function learnFact(rec, person, { id = null, text, from = [], at = Date.now(), shown = null, list = openPeople()?.list }) {
        const words = factWords(text);
        if (!words) return false;
        const p = isPlainObject(rec.people[person.id]) ? rec.people[person.id] : (rec.people[person.id] = { name: person.name, facts: [] });
        if (!Array.isArray(p.facts)) p.facts = [];
        const same = findFact(factsAbout(rec, person.id, list), { id, words });
        if (!same) {
            p.facts.push({ id: id || newFactId(), text: words, from, at });
            return true;
        }
        const there = !same.from?.length || !shown || same.from.some(x => shown.has(x.m));
        if (same.from?.length) { if (from.length) same.from = [...same.from, ...from.filter(x => !same.from.some(y => y.m === x.m))]; else if (!there) same.from = []; }
        return !there && !same.removed;
    }
    const newFactId = () => `fact-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

    // ----- Your own changes (F10, 0.7.1) -----
    // The saved fact, found again by its ID each time. After two people were made one, the same words may
    // be saved twice for them: those become this one, or the other would show instead.
    function yourFact(personId, factId) {
        const open = knowledgeRecord(), list = openPeople()?.list;
        const facts = open && list ? factsAbout(open.rec, resolveIn(list, personId)?.id || personId, list) : [];
        const fact = facts.find(f => f.id === factId);
        if (!fact) return null;
        for (const p of Object.values(open.rec.people)) {
            if (!Array.isArray(p.facts)) continue;
            p.facts = p.facts.filter(f => {
                if (f === fact || !facts.includes(f) || !f.removed !== !fact.removed || plainName(f.text) !== plainName(fact.text)) return true;
                fact.from = fact.from?.length && f.from?.length ? [...fact.from, ...f.from.filter(x => !fact.from.some(y => y.m === x.m))] : [];
                if (f.by) fact.by = f.by;
                if (f.was?.length) fact.was = [...new Set([...(fact.was || []), ...f.was])];
                return false;
            });
        }
        return { key: open.key, rec: open.rec, fact, facts };
    }
    const showsFor = personId => whoKnows().find(p => p.id === personId)?.facts || [];

    // people: [{ id, name }]. { added: [names], knew: [names] }
    function addFact(text, whom) {
        const words = factWords(text), open = words ? knowledgeRecord({ create: true }) : null, list = openPeople()?.list;
        const out = { added: [], knew: [] };
        if (!open || !list) return out;
        for (const who of whom) {
            // Someone only a scene has named becomes one of Core's people now.
            const person = resolveIn(list, who.id || knowerFor(who.name, open.key)?.id);
            if (!person) continue;
            if (showsFor(person.id).some(f => plainName(f.text) === plainName(words))) { out.knew.push(person.name); continue; }
            const had = findFact(factsAbout(open.rec, person.id, list), { words });
            // Known from a version that isn't showing, or removed before: now it's yours, and stays.
            if (had && sameWords(had.text, words)) { delete had.removed; Object.assign(had, { by: 'you', from: [], at: Date.now() }); }
            else {
                const p = isPlainObject(open.rec.people[person.id]) ? open.rec.people[person.id] : (open.rec.people[person.id] = { name: person.name, facts: [] });
                (Array.isArray(p.facts) ? p.facts : (p.facts = [])).push({ id: newFactId(), text: words, from: [], at: Date.now(), by: 'you' });
            }
            out.added.push(person.name);
        }
        if (out.added.length) knowledgeChanged(open.key);
        return out;
    }
    // 'saved' | 'same' | 'known' (they already know those words) | 'gone'
    function editFact(personId, factId, text) {
        const words = factWords(text), mine = yourFact(personId, factId);
        if (!mine || !words) return 'gone';
        if (mine.fact.text === words) return 'same';
        if (showsFor(personId).some(f => f.id !== factId && plainName(f.text) === plainName(words))) return 'known';
        const was = [...(mine.fact.was || []), mine.fact.text].filter((w, i, all) => !sameWords(w, words) && all.findIndex(x => sameWords(x, w)) === i);
        mine.fact.text = words;
        if (was.length) mine.fact.was = was; else delete mine.fact.was;
        knowledgeChanged(mine.key);
        return 'saved';
    }
    function removeFact(personId, factId, away = true) {
        const mine = yourFact(personId, factId);
        if (!mine) return false;
        if (away) mine.fact.removed = Date.now(); else delete mine.fact.removed;
        knowledgeChanged(mine.key);
        return true;
    }
    // Only one you removed first. Nothing is kept, and no copy is made.
    function deleteFact(personId, factId) {
        const mine = yourFact(personId, factId);
        if (!mine?.fact.removed) return false;
        for (const p of Object.values(mine.rec.people)) if (Array.isArray(p.facts)) p.facts = p.facts.filter(f => f !== mine.fact);
        knowledgeChanged(mine.key);
        return true;
    }

    function knowledgeChanged(key) {
        const store = knowledgeStore(false);
        if (store?.chats[key]) store.chats[key].updatedAt = Date.now();
        save();
        try { globalThis.dispatchEvent?.(new CustomEvent(KNOW_EVENT, { detail: { key } })); } catch { /* no listeners */ }
        refreshPanel();
    }

    // Whom a name the AI wrote is about: { id, name }. Your persona by name first; a name that fits
    // several people is this chat's card or your persona when exactly one of them is, else the "not sure who"
    // person; a new name becomes someone new.
    function knowerFor(name, key) {
        const open = openPeople(key), list = open?.list;
        if (!list) return null;
        const me = String(ctx()?.name1 ?? '').trim();
        const asPerson = id => { const p = resolveIn(list, id); return p ? { id: p.id, name: p.name } : null; };
        const mine = selectedPersonaIds(list);
        if (me && nameKey(name) === nameKey(me) && mine.length) return asPerson(mine[0]);
        const found = findIn(list, name);
        if (found.status === 'found') return asPerson(found.id);
        if (found.status === 'ambiguous') {
            const cards = new Set(openChatCards().map(c => c.avatar));
            const sure = found.people.filter(p => mine.includes(p.id) || (p.link?.type === 'card' && cards.has(p.link.avatar)));
            if (sure.length === 1) return asPerson(sure[0].id);
            const unsure = found.people.find(p => p.unconfirmed && nameKey(p.name) === nameKey(name));
            if (unsure) return asPerson(unsure.id);
            return asPerson(people.add(name, { unconfirmed: true, key: open.key }).id);
        }
        return asPerson(people.add(name, { grow: true, key: open.key }).id);
    }

    // One request for JSON. The second way (SillyTavern's quiet prompt) is built from the open chat, so it
    // is used only while that is still the chat being read.
    async function askForJson(prompt, key) {
        const st = ctx();
        if (typeof st?.generateRaw !== 'function' && typeof st?.generateQuietPrompt !== 'function') throw new Error("This SillyTavern version doesn't let extensions ask the AI.");
        let failed = null;
        if (typeof st.generateRaw === 'function') {
            // No limit on the reply: a small one leaves reasoning models with no words left for the answer.
            try { const raw = await st.generateRaw({ prompt, trimNames: false }); if (String(raw || '').trim()) return { text: raw, direct: true }; }
            catch (error) { failed = error; }
        }
        if (chatKey(KNOW_OWNER) !== key) throw new Error("The chat changed while the AI was reading, so nothing was added. Open that chat and try again.");
        if (typeof st.generateQuietPrompt === 'function') {
            try { const raw = await st.generateQuietPrompt({ quietPrompt: prompt, quietToLoud: false, skipWIAN: true }); if (String(raw || '').trim()) return { text: raw, direct: false }; }
            catch (error) { failed = failed || error; }
        }
        if (failed && !/no message generated/i.test(String(failed?.message || ''))) throw failed;
        throw new Error('The AI sent an empty reply. Models that think first can use up their whole reply; try raising Max Response Length.');
    }
    function readFactsJson(raw) {
        const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '');
        const start = text.indexOf('{'), end = text.lastIndexOf('}');
        if (start < 0 || end <= start) return null;
        const cut = text.slice(start, end + 1);
        for (const t of [cut, cut.replace(/,\s*([}\]])/g, '$1')]) { try { const v = JSON.parse(t); if (Array.isArray(v?.characters)) return v; } catch { /* the next way */ } }
        return null;
    }
    const FACTS_SHAPE = '{"characters":[{"name":"Character","facts":[{"fact":"concise fact","confidence":"explicit","sourceIndex":12,"sourceType":"witnessed|told|digital|inferred"}]}]}';

    // What is known, for a prompt: each person's newest facts.
    function knowledgeDigest() {
        const all = whoKnows();
        return all.length ? all.map(p => `${p.name} ${p.tag === 'YOU' ? '[USER PERSONA — PLAYER CONTROLLED; continuity/reference only]' : '[NPC]'}\n${p.facts.slice(-20).map(f => `- ${f.text}`).join('\n')}`).join('\n\n') : '(Nothing recorded yet.)';
    }

    // What you removed, and what an edited fact said before: the AI may word it differently each time.
    function rejectedDigest() {
        const rec = knowledgeRecord()?.rec, list = openPeople()?.list;
        const lines = Object.entries(rec?.people || {}).flatMap(([id, p]) => (Array.isArray(p.facts) ? p.facts : [])
            .flatMap(f => [...(f.was || []), ...(f.removed ? [f.text] : [])].map(text => ({ at: f.removed || f.at || 0, line: `- ${(list && resolveIn(list, id)?.name) || p.name}: ${text}` }))));
        return lines.length ? `\nRejected by the user (wrong or unwanted; never return these for that person, in any wording):\n${lines.sort((a, b) => b.at - a.at).slice(0, 40).map(x => x.line).join('\n')}\n` : '';
    }

    function factsPrompt(batch, me, name) {
        const lines = batch.map(({ msg, index }) => `[SOURCE ${index}] ${msg.is_user ? (msg.name || me) : (msg.name || name || '{{char}}')}: ${shownWords(msg)}`).join('\n\n');
        return `Extract durable character knowledge from this roleplay transcript.

Rules:
- Do not make characters omniscient.
- A character knows a fact only if they witnessed it, were told it, read/authored a digital message containing it, or clearly inferred it.
- Audience narration does not automatically become character knowledge.
- ${me} is the USER PERSONA and is always player-controlled.
- ${me}'s ledger exists only to record what the player-character knows, believes, or is meaningfully unaware of for continuity/reference.
- Never use the ledger to invent or decide ${me}'s dialogue, thoughts, feelings, actions, choices, reactions, or intentions.
- ${me} does not gain audience-only information automatically.
- An absence of a fact is NOT proof that ${me} does not know it. Record meaningful unawareness only when the RP actually establishes it.
- Omit uncertain facts.
- Do not repeat facts already in the current ledger.
- Do not invent dates, times, motives, secrets, or facts.
- Use concise durable facts.
- "sourceIndex" is the number of the [SOURCE] message the fact comes from.
- Return only one JSON object. Do not use markdown fences, prose, comments, or trailing commas.
- If no durable facts were learned, return {"characters":[]} exactly.

Current ledger:
${knowledgeDigest()}
${rejectedDigest()}
Transcript:
${lines}

Return:
${FACTS_SHAPE}`;
    }

    // The messages the next press reads: the newest 30 the first time, then the newest 12 not read yet.
    function nextToRead() {
        const unread = unreadMessages(), read = knowledgeRecord()?.rec.read || {};
        return unread.slice(Object.keys(read).length ? -LATER_READ : -FIRST_READ);
    }

    // { status: 'done', added, read } | { status: 'nothing' | 'busy' | 'no-chat' } | { status: 'failed', error }
    async function findFacts() {
        const open = currentChatInfo() ? knowledgeRecord({ create: true }) : null;
        if (!open) return { status: 'no-chat' };
        const { key } = open;
        if (finding.has(key)) return { status: 'busy' };
        const batch = nextToRead();
        if (!batch.length) return { status: 'nothing' };
        const st = ctx(), me = String(st.name1 ?? '').trim() || 'the user persona';
        // The marks are taken now: the words the AI is given, even if a message is swiped while it reads.
        const given = new Map(batch.map(x => [x.index, x]));
        finding.add(key);
        refreshPanel();
        try {
            const reply = await askForJson(factsPrompt(batch, me, st.name2), key);
            let parsed = readFactsJson(reply.text), direct = reply.direct;
            if (!parsed) {
                const again = await askForJson(`Repair the following model output into STRICT valid JSON.\n\nRequired schema:\n${FACTS_SHAPE}\n\nRules:\n- Preserve the meaning of the supplied output.\n- Do not invent new facts.\n- Return ONLY the corrected JSON object.\n- No markdown fences or commentary.\n\nOUTPUT TO REPAIR:\n${String(reply.text).slice(0, 12000)}`, key);
                parsed = readFactsJson(again.text);
                direct = direct && again.direct;
            }
            if (!parsed) throw new Error("The AI's reply couldn't be read, so nothing was added. Try again.");
            // Only ever into the chat this started in.
            const rec = knowledgeStore(false)?.chats?.[key];
            if (!rec) return { status: 'failed', error: 'The chat this started in has no Neon data any more, so nothing was added.' };
            const shown = chatKey(KNOW_OWNER) === key ? markedMessages() : null;
            const list = openPeople(key)?.list;
            let added = 0;
            for (const c of parsed.characters) {
                const facts = (Array.isArray(c?.facts) ? c.facts : []).slice(0, 50), name = String(c?.name ?? '').trim();
                let who = null;
                for (const f of facts) {
                    const source = Number.isInteger(f?.sourceIndex) ? given.get(f.sourceIndex) : null;
                    // Someone deleted for good stays gone in messages from before that.
                    if (!String(f?.fact ?? '').trim() || (list && isForgottenName(list, name, (source || batch[batch.length - 1]).index, (source || batch[batch.length - 1]).msg))) continue;
                    who = who || knowerFor(name, key);
                    if (!who) break;
                    const type = SAW[String(f.sourceType ?? '').trim().toLowerCase()] ? String(f.sourceType).trim().toLowerCase() : null;
                    if (learnFact(rec, who, { text: f.fact, from: source ? [{ m: source.mark, ...(type ? { type } : {}) }] : [], shown, list })) added++;
                }
            }
            // Only a direct, readable reply proves these messages were read ("nobody learned anything" counts).
            if (direct) for (const x of batch) rec.read[x.mark] = 1;
            knowledgeChanged(key);
            return { status: 'done', added, read: direct ? batch.length : 0, elsewhere: chatKey(KNOW_OWNER) !== key };
        } catch (error) {
            console.warn('[Neon Core] Find new facts failed; nothing was added', error);
            return { status: 'failed', error: String(error?.message || 'Finding facts failed.') };
        } finally {
            finding.delete(key);
            refreshPanel();
        }
    }

    // For other extensions. Everything returned is a copy.
    const knowledge = Object.freeze({
        version: 1,
        event: KNOW_EVENT,
        // [{ id, name, tag: 'BOT' | 'YOU' | 'NPC', facts: [{ id, text, from: [{ index, type }], at, by?: 'you', edited? }] }]
        list: () => whoKnows(),
        factsOf: id => { const list = openPeople()?.list, p = list ? resolveIn(list, id) : null; return whoKnows().find(x => x.id === (p?.id || id))?.facts || []; },
        unread: () => unreadMessages().length,
        find: findFacts,
        // The mark of a message's words (sent matters only for short ones), to say where a fact came from.
        markOf: (text, sent) => (String(text ?? '').trim() ? versionMark(String(text), sent) : null),
        // Neon Digital's facts from before 0.7.0: { people: [{ id, name, facts: [{ id, text, from, at }] }], read: [marks] }.
        // Only ever adds, and adding the same again changes nothing.
        takeIn(data) {
            const open = knowledgeRecord({ create: true });
            if (!open) return { status: 'failed', error: 'no chat is open' };
            let facts = 0;
            for (const p of data?.people || []) for (const f of p.facts || []) if (learnFact(open.rec, { id: p.id, name: p.name }, { ...clone(f), shown: new Set() })) facts++;
            for (const m of data?.read || []) open.rec.read[m] = 1;
            knowledgeChanged(open.key);
            return { status: 'taken', key: open.key, facts };
        },
        // True when every one of those facts and read messages is here (also one you edited or removed since).
        holds(data) {
            const rec = knowledgeRecord()?.rec;
            const none = !(data?.people || []).some(p => p.facts?.length) && !data?.read?.length;
            if (!rec) return none;
            return (data?.people || []).every(p => (p.facts || []).every(f => factsAbout(rec, p.id, openPeople()?.list).some(x => (x.id === f.id || [x.text, ...(x.was || [])].some(w => sameWords(w, factWords(f.text))))
                && (!x.from?.length || (f.from?.length && f.from.every(s => x.from.some(y => y.m === s.m)))))))
                && (data?.read || []).every(m => rec.read[m]);
        }
    });

    const factsHeld = (record, ids) => Object.entries(record?.people || {}).filter(([id]) => ids.includes(id)).reduce((n, [, p]) => n + (p?.facts?.length || 0), 0);
    const factCount = n => `${n} fact${n === 1 ? '' : 's'}`;
    registerChatStore(KNOW_OWNER, {
        label: 'Neon Core (knowledge)',
        getStore: () => knowledgeStore(false),
        onRestore: key => knowledgeChanged(key),
        describe: record => ({ count: factsHeld(record, Object.keys(record?.people || {})), one: 'fact', many: 'facts' }),
        // Counted as the Knowledge tab does (what shows now).
        uses: (_record, { ids = [] } = {}) => { const n = whoKnows().filter(p => ids.includes(p.id)).reduce((c, p) => c + p.facts.length, 0); return n ? [`Knows ${factCount(n)}`] : []; },
        forget: {
            plan: (record, { ids = [] } = {}) => { const n = factsHeld(record, ids); return n ? { lines: [`Core: what they know (${factCount(n)})`] } : null; },
            apply: (record, { ids = [] } = {}) => { for (const id of ids) delete record.people?.[id]; }
        }
    });

    // ===== The Core panel (0.6.3; timeline and places 0.6.4) =====
    // Core's own button (the connected dots, above Digital's) and its panel: the scene now, Core's
    // questions, your corrections, the timeline and places (0.6.4), and the settings for the row under the newest reply. Everything goes
    // through correctScene, answerScene and undoScene, so nothing here writes to the chat. A click on
    // the row under a reply opens it too.
    const PART_ICONS = { when: 'fa-clock', where: 'fa-location-dot', who: 'fa-users' };
    const PART_LABELS = { when: 'When', where: 'Where', weather: 'Weather', who: "Who's there" };
    const PART_WORDS = { when: 'date and time', where: 'place', weather: 'weather', who: "who's there" };
    const MONTH_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const WEEKDAY_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const WEATHERS = ['Sunny', 'Clear night', 'Partly cloudy', 'Cloudy', 'Rain', 'Storm', 'Snow', 'Fog', 'Windy'];
    const LENGTH_UNITS = { days: 1, weeks: 7, months: 30.4375, years: 365.25 };
    const OTHER = 'other', NONE = 'none';
    // Kept only while the page is open: questions put off, half-made answers and what was just answered
    // belong to the open chat and go when it changes.
    const panelUi = { tab: 'scene', key: null, later: new Set(), picks: {}, saved: [], allNotes: false, removed: [], showRemoved: false, knows: new Set(), allFacts: new Set(), undoFacts: new Set(), showRemovedFacts: false };
    let coreCount = 0;
    let panelRoot = null, panelEl = null, panelDialogEl = null;
    let panelDialog = null; // the open correction

    const fa = icon => `<span class="fa-solid ${icon}" aria-hidden="true"></span>`;
    const actionButton = (action, label, { data = {}, main = false, small = false, off = false, danger = false } = {}) => `<button type="button" class="neon-core-btn${main ? ' main' : ''}${danger ? ' danger' : ''}${small ? ' small' : ''}" data-nc="${action}"${Object.entries(data).map(([k, v]) => ` data-${k}="${escapeHtml(v)}"`).join('')}${off ? ' disabled' : ''}>${escapeHtml(label)}</button>`;
    const messageButton = index => actionButton('goto', `Message #${index}`, { small: true, data: { index } });
    const rangeButton = index => actionButton('goto', `#${index}`, { small: true, data: { index } });
    const daysText = n => `${n} day${n === 1 ? '' : 's'}`;
    const toast = (kind, text) => globalThis.toastr?.[kind]?.(text, 'Neon Core');
    const panelOpen = () => !!panelRoot && !panelRoot.hidden;

    function panelScene() {
        const open = sceneRecord();
        const key = open?.key ?? null;
        if (key !== panelUi.key) {
            Object.assign(panelUi, { key, later: new Set(), picks: {}, saved: [], allNotes: false, removed: [], showRemoved: false, knows: new Set(), allFacts: new Set(), undoFacts: new Set(), showRemovedFacts: false });
            closePanelDialog();
        }
        return open ? { open, now: readOpen(open) } : null;
    }

    // ----- The Scene tab -----
    function partRow(field, now) {
        const s = now.scene, mine = s.corrected[field];
        const text = field === 'when' ? s.when?.text ?? null : partText(field, s[field]);
        const notes = [];
        if (field === 'when' && s.when) {
            if (now.clock.day !== null && !s.when.flashback) notes.push(`Story day ${now.clock.day}`);
            if (s.when.flashback) notes.push('A flashback: no days are counted');
            if (s.when.source === 'hearts-bar') notes.push('Date from an old hearts bar');
            if (s.when.lastKnown) notes.push(s.when.moved ? `Last known, moved on ${daysText(s.when.moved)} by the story` : 'Last known');
        }
        if (mine) notes.push(`The AI wrote: ${mine.wrote || 'nothing'}`);
        const icon = field === 'weather' ? weatherIcon(s.weather, s.when?.text) : PART_ICONS[field];
        const button = `<span class="neon-core-row-buttons">${actionButton('correct', mine ? 'Change' : text ? 'Correct' : 'Set', { small: true, data: { field }, off: now.newest === null })}${mine ? actionButton('undo', 'Undo', { small: true, data: { id: mine.id } }) : ''}</span>`;
        return `<div class="neon-core-row"><span class="neon-core-key">${fa(icon)}${PART_LABELS[field]}</span><span class="neon-core-value${text ? '' : ' unset'}">${escapeHtml(text || 'Not set')}${mine ? ` <span class="neon-core-fixed">${fa('fa-pen')} corrected by you</span>` : ''}${notes.map(n => `<small>${escapeHtml(n)}</small>`).join('')}</span>${button}</div>`;
    }

    function currentSceneHtml(now) {
        const s = now.scene;
        const any = s.when || s.where || s.weather || s.who.length || Object.keys(s.corrected).length;
        const from = s.index ?? s.when?.index ?? null;
        const note = !any ? (now.newest === null ? "The story hasn't started yet. Core fills this in from the first reply." : "The story hasn't said yet. Core fills this in from the next reply that does, or you can set it yourself.")
            : from === null ? '' : `${s.lastKnown ? 'Last known, from' : 'From'} message #${from}`;
        return `<div class="neon-core-card"><b>Current scene</b>${note ? `<p class="neon-core-note">${escapeHtml(note)}</p>` : ''}${SCENE_FIELDS.filter(f => f === 'when' || barShows(f)).map(f => partRow(f, now)).join('')}</div>`;
    }

    // Each question in plain words: its title, what Core saw, and the answers (a list to choose from,
    // "how long", or buttons).
    function questionParts(q) {
        const change = q.from ? `${q.from.text} → ${q.to}.` : `${q.to}.`;
        const said = q.said?.[0] ? ` (“${q.said[0]}”)` : '';
        if (q.why === 'jump') return { title: `The date moved ${daysText(q.gap)}. Is that right?`, note: `${change} The story doesn't mention time passing.`, options: [
            ['passed', `Yes, ${daysText(q.gap)} passed`, `The story clock moves on ${daysText(q.gap)}.`], ['wrong', 'No, the date is wrong', 'You choose the right date next.'], ['flashback', "It's a flashback or a dream", 'The date shows, but no days are counted.']] };
        if (q.why === 'backwards') return { title: 'The date went back. Is that right?', note: change, options: [
            ['right', 'Yes, the date is right', "The story clock doesn't go back. It counts on from this date."], ['wrong', 'No, the date is wrong', 'You choose the right date next.'], ['flashback', "It's a flashback or a dream", 'The date shows, but no days are counted.']] };
        if (q.why === 'disagree') return { title: "The date and the story don't agree. Which is right?", note: `${change} That is ${daysText(q.gap)}, but the story says about ${daysText(q.stated)}${said}.`, options: [
            ['date', `The date: ${daysText(q.gap)} passed`, ''], ['story', `The story: about ${daysText(q.stated)} passed`, q.suggest ? `The date becomes ${q.suggest}.` : 'You choose the right date next.'], ['length', 'Neither', 'You say how long it was.']] };
        if (q.why === 'unclear') return { title: 'How long was that?', note: `${change} Core can't work out how many days that is.`, length: true };
        if (q.why === 'length') return { title: 'How long was that?', note: `Message #${q.index} says “${q.said[0]}”.`, length: true };
        if (q.why === 'return') return { title: `Did the story go back to ${q.place}?`, note: `You corrected this place before. Message #${q.index} names it again.`, buttons: [['yes', 'Yes, they went there'], ['no', `No, still ${q.yours || 'my correction'}`]] };
        return { title: 'Which date is right?', note: `You corrected the date before (${q.yours}). Message #${q.index} now says ${q.to}.`, buttons: [['right', `${q.to} is right`], ['shift', `It should be ${q.suggest}`]] };
    }

    function questionHtml(q) {
        const p = questionParts(q), pick = panelUi.picks[q.id] || {};
        const data = { id: q.id };
        const choice = pick.choice || p.options?.[0][0];
        const length = `<div class="neon-core-length"><input type="text" inputmode="decimal" data-nc-length="n" data-id="${escapeHtml(q.id)}" value="${escapeHtml(pick.n ?? '')}" placeholder="Number" aria-label="How many"><select data-nc-length="unit" data-id="${escapeHtml(q.id)}" aria-label="Days, weeks, months or years">${Object.keys(LENGTH_UNITS).map(u => `<option value="${u}"${u === (pick.unit || 'days') ? ' selected' : ''}>${u}</option>`).join('')}</select></div>`;
        const later = actionButton('later', 'Ask me later', { data });
        const body = p.options ? p.options.map(([v, label, small]) => `<label class="neon-core-option${v === choice ? ' on' : ''}"><input type="radio" name="neon-core-q-${escapeHtml(q.id)}" data-nc-choice="${escapeHtml(q.id)}" value="${v}"${v === choice ? ' checked' : ''}><span>${escapeHtml(label)}${small ? `<small>${escapeHtml(small)}</small>` : ''}</span></label>`).join('')
            + (choice === 'length' ? length : '') + `<div class="neon-core-btns">${actionButton('answer', 'Save', { main: true, data })}${later}</div>`
            : p.length ? `${length}<div class="neon-core-btns">${actionButton('answer', 'Save', { main: true, data })}${actionButton('no-time', 'No time passed', { data })}${later}</div>`
                : `<div class="neon-core-btns">${p.buttons.map(([v, label], i) => actionButton('answer', label, { main: !i, data: { ...data, choice: v } })).join('')}${later}</div>`;
        return `<div class="neon-core-card ask"><p class="neon-core-eyebrow">Needs your answer</p><b>${escapeHtml(p.title)}</b><p class="neon-core-note">${escapeHtml(p.note)} ${messageButton(q.index)}</p>${body}</div>`;
    }

    function sceneTabHtml(now) {
        const waiting = now.questions.filter(q => !panelUi.later.has(q.id));
        const put = now.questions.length - waiting.length;
        const notes = new Set(sceneRecord()?.rec.notes.map(n => n.id));
        panelUi.saved = panelUi.saved.filter(x => x.ids.some(id => notes.has(id)));
        return panelUi.saved.map((x, i) => `<div class="neon-core-saved"><span>${escapeHtml(x.text)}</span>${actionButton('undo-saved', 'Undo', { small: true, data: { index: i } })}</div>`).join('')
            + waiting.map(questionHtml).join('')
            + (put ? `<div class="neon-core-saved"><span>${put} question${put === 1 ? '' : 's'} put off for later.</span>${actionButton('show-later', 'Show', { small: true })}</div>` : '')
            + currentSceneHtml(now)
            + '<p class="neon-core-note">Core never changes your chat. Backups are in Extensions → Neon Backups.</p>';
    }

    const settingsTabHtml = () => `<div class="neon-core-card"><b>Show in the scene</b><div class="neon-core-switches">${Object.entries(BAR_PARTS).map(([part, label]) => `<label><input type="checkbox" data-neon-core-bar="${part}"${barShows(part) ? ' checked' : ''}><span>${escapeHtml(label)}</span></label>`).join('')}</div><p class="neon-core-note">The date and time always show. Anything you switch off here is hidden under your replies and in this panel. Core still keeps track of it, so nothing is lost when you switch it back on.</p></div>`;

    // Every answer and correction of yours in this chat, newest first, each with Undo (0.6.6). The Undo
    // line on the Scene tab goes when the panel closes; this list stays.
    const NOTES_SHOWN = 5;
    const NOTE_QUESTIONS = { jump: 'The date moved', backwards: 'The date went back', disagree: "The date and the story didn't agree", unclear: 'How long was that?', length: 'How long was that?', return: 'A place you corrected came back', follow: 'The date followed one you corrected' };
    const NOTE_REST = { resting: 'on another swipe', edited: 'not used now', here: 'not used now', unsure: 'not used now' };
    const noteTime = at => { try { return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return ''; } };
    function noteRowHtml(n, status) {
        const fix = n.type === 'fix';
        const text = fix ? partText(n.field, n.field === 'when' && n.value ? { text: n.value } : n.value) || 'not set' : answerText(n);
        const at = status?.index ?? n.index, rest = NOTE_REST[status?.status];
        const small = [`Message #${at}`, noteTime(n.at), fix ? `the AI wrote: ${n.wrote || 'nothing'}` : ''].filter(Boolean).join(' · ');
        return `<div class="neon-core-row"><span class="neon-core-value"><b>${escapeHtml(fix ? PART_LABELS[n.field] : NOTE_QUESTIONS[n.why])}</b> → ${escapeHtml(text)}${rest ? ` <span class="neon-core-fixed">${rest}</span>` : ''}<small>${escapeHtml(small)}</small></span>${actionButton('undo', 'Undo', { small: true, data: { id: n.id } })}</div>`;
    }
    function notesListHtml(at) {
        const notes = at ? [...at.open.rec.notes].reverse() : [];
        const shown = panelUi.allNotes ? notes : notes.slice(0, NOTES_SHOWN);
        return `<div class="neon-core-card neon-core-notes"><b>Your answers and corrections${notes.length ? ` · ${notes.length}` : ''}</b><p class="neon-core-note">${notes.length ? 'Everything you answered or corrected in this chat, newest first. Undo a correction and the scene shows what the AI wrote again; undo an answer and Core asks again. Changes to places have their Undo on the Places tab.' : 'Nothing yet in this chat. What you answer or correct is listed here, so you can undo it at any time.'}</p>`
            + shown.map(n => noteRowHtml(n, at.now.noteStatus[n.id])).join('')
            + (notes.length > NOTES_SHOWN ? `<div class="neon-core-btns">${actionButton('all-notes', panelUi.allNotes ? 'Show fewer' : `Show ${notes.length - NOTES_SHOWN} older`, { small: true })}</div>` : '') + '</div>';
    }

    // ----- The Timeline tab (0.6.4) -----
    // The story by day, oldest first. One line per stay: replies in the same place on the same day are
    // one line, with everyone who was there, from its first reply and time to its last.
    function storyDays(now) {
        const days = [];
        let g = null;
        for (const e of now.entries) {
            const w = e.when ? parseWhen(e.when) : null, dated = w && w.kind !== 'time' ? w : null;
            const gap = g?.when && dated ? dayGap(g.when, dated, null) : 0;
            // The same story day with another date: Core is asking about that date, so both show.
            if (!g || g.day !== e.day || g.flashback !== !!e.flashback || gap) days.push(g = { day: e.day, flashback: !!e.flashback, when: null, rows: [] });
            if (dated && !g.when) { g.when = dated; g.hearts = e.whenSource === 'hearts-bar'; }
            const last = g.rows[g.rows.length - 1];
            if (last && (!e.where || samePlace(e.where, last.where))) {
                last.weather = e.weather || last.weather;
                last.time = last.time ?? e.time;
                last.until = e.time ?? last.until;
                last.last = e.index;
                last.who.push(...e.who.filter(n => !last.who.some(x => plainName(x) === plainName(n))));
                last.fixed = last.fixed || !!e.fixed;
            } else g.rows.push({ index: e.index, last: e.index, time: e.time, until: e.time, when: e.when, where: e.where, weather: e.weather, who: [...e.who], fixed: !!e.fixed });
        }
        for (const d of days) d.label = d.when ? whenText(d.when, 0, null) : `Story day ${d.day + 1}`;
        return days;
    }

    const showsOlder = () => getRoot(false)?.timeline?.older === true;
    function setShowsOlder(on) {
        const root = getRoot(true);
        if (!root) return;
        root.timeline = { ...(isPlainObject(root.timeline) ? root.timeline : {}), older: !!on };
        save();
    }
    const DAYS_SHOWN = 2;

    function timelineTabHtml(now) {
        const days = storyDays(now);
        if (!days.length) return '<div class="neon-core-card"><b>Nothing here yet</b><p class="neon-core-note">Core fills this in from the replies that say when and where the story is.</p></div>';
        const older = Math.max(0, days.length - DAYS_SHOWN), all = showsOlder();
        const row = r => {
            const extras = [barShows('who') && r.who.length ? `${fa('fa-users')} ${escapeHtml(r.who.join(', '))}` : '', barShows('weather') && r.weather ? `${fa(weatherIcon(r.weather, r.when))} ${escapeHtml(r.weather)}` : ''].filter(Boolean);
            return `<div class="neon-core-stay"><time>${r.time === null ? '' : `<span>${escapeHtml(timeText(r.time))}</span>`}${r.until === r.time ? '' : ` <span>to ${escapeHtml(timeText(r.until))}</span>`}</time><span${r.where ? '' : ' class="unset"'}>${fa('fa-location-dot')} ${escapeHtml(partText('where', r.where) || 'Place not set')}${r.fixed ? ` <span class="neon-core-fixed" title="Corrected by you">${fa('fa-pen')}</span>` : ''}${extras.length ? `<small>${extras.map(x => `<span>${x}</span>`).join(' ')}</small>` : ''}</span><span class="neon-core-ends">${r.last === r.index ? messageButton(r.index) : `Messages ${rangeButton(r.index)} to ${rangeButton(r.last)}`}</span></div>`;
        };
        const day = d => {
            const small = d.flashback ? 'A flashback: no days are counted' : [d.label.endsWith(`ay ${d.day + 1}`) ? '' : `Story day ${d.day + 1}`, d.hearts ? 'date from an old hearts bar' : ''].filter(Boolean).join(' · ');
            return `<div class="neon-core-day">${escapeHtml(d.label)}${small ? `<small>${escapeHtml(small)}</small>` : ''}</div>${d.rows.map(row).join('')}`;
        };
        return `<div class="neon-core-card timeline">${older ? `<div class="neon-core-older-days">${actionButton('older', all ? 'Hide older days' : `Show ${older} older day${older === 1 ? '' : 's'}`, { small: true })}</div>` : ''}${(all ? days : days.slice(-DAYS_SHOWN)).map(day).join('')}</div>`;
    }

    // ----- The Places tab (0.6.4) -----
    // Every place the story has been, under your names, the latest first: { place, visits, last, here, rooms }.
    function placesSeen(now) {
        const list = [];
        for (const d of storyDays(now)) for (const r of d.rows) {
            if (!r.where) continue;
            const here = samePlace(r.where, now.scene.where);
            let p = list.find(x => plainName(x.place) === plainName(r.where.place));
            if (p) list.splice(list.indexOf(p), 1); else p = { rooms: [], visits: 0 };
            list.unshift(p);
            Object.assign(p, { place: r.where.place, visits: p.visits + 1, last: d.label, here: p.here || here });
            if (!r.where.room) continue;
            const room = p.rooms.find(x => plainName(x.name) === plainName(r.where.room));
            if (room) Object.assign(room, { name: r.where.room, last: d.label, here }); else p.rooms.push({ name: r.where.room, last: d.label, here });
        }
        return list;
    }
    const lastThere = x => (x.here ? 'here now' : `last there ${x.last}`);

    // What you changed, by the place or room it ended up as: { where, id, text }.
    function placeChanges(rules = []) {
        const out = [];
        rules.forEach((r, i) => {
            const where = namePlace(rules.slice(i + 1).filter(x => x.batch !== r.batch), r.to), was = r.from.room || r.from.place;
            const newName = r.type !== 'rename' && plainName(was) !== plainName(r.to.room || r.to.place) ? `was ${was}, ` : '';
            const text = { rename: `was ${was}`, combine: `${was} is the same place`, split: `${newName}split from ${r.from.place} by you`, move: `${newName}moved from ${r.from.place} by you`, under: `${newName}put in ${r.to.place} by you` }[r.type];
            // Renamed twice: only the last one can be undone, then the one before it.
            if (r.type === 'rename') { const old = out.findIndex(x => x.rename && samePlace(x.where, where)); if (old >= 0) out.splice(old, 1); }
            out.push({ where, id: r.id, text, rename: r.type === 'rename' });
        });
        return out;
    }

    // Names that may mean one place. Only ever suggested, at most three at a time.
    function placeSuggestions(list, rec) {
        const out = [], apart = new Set(rec.placesApart || []);
        const wordsOf = p => plainName(p.place).split(' ');
        const add = x => { if (out.length < 3 && !apart.has(x.id) && !out.some(o => o.id === x.id)) out.push(x); };
        for (const a of list) for (const b of list) {
            if (a === b) continue;
            const id = [plainName(a.place), plainName(b.place)].sort().join('~');
            const room = a.rooms.length ? null : b.rooms.find(r => plainName(r.name) === plainName(a.place));
            if (room) { add({ id, type: 'under', from: { place: a.place, room: null }, to: { place: b.place, room: room.name }, ask: `Is “${a.place}” the room in ${b.place}?`, yes: 'Yes, put it there' }); continue; }
            const small = wordsOf(a), big = wordsOf(b);
            if (small.length >= big.length || !small.every(w => big.includes(w)) || !small.some(w => w.length > 3)) continue;
            const [keep, drop] = a.visits > b.visits ? [a, b] : [b, a];
            add({ id, type: 'combine', from: { place: drop.place, room: null }, to: { place: keep.place, room: null }, ask: `Is “${drop.place}” the same place as “${keep.place}”?`, yes: 'Yes, the same place' });
        }
        return out;
    }

    function placesTabHtml(at) {
        const list = placesSeen(at.now), changes = placeChanges(at.open.rec.places);
        if (!list.length) return '<div class="neon-core-card"><b>No places yet</b><p class="neon-core-note">Core adds each place the story goes to.</p></div>';
        const changed = where => changes.filter(c => samePlace(c.where, where)).map(c => `<span class="neon-core-change"><small>${escapeHtml(c.text)}</small> ${actionButton('undo-place', 'Undo', { small: true, data: { id: c.id } })}</span>`).join('');
        return placeSuggestions(list, at.open.rec).map(x => `<div class="neon-core-saved"><span>${escapeHtml(x.ask)}</span><span class="neon-core-pair">${actionButton('same-place', x.yes, { small: true, data: { id: x.id } })}${actionButton('apart', 'No', { small: true, data: { id: x.id } })}</span></div>`).join('')
            + list.map(p => `<div class="neon-core-card place"><div class="neon-core-place"><span><b>${escapeHtml(p.place)}</b> <small>${p.rooms.length ? `${p.rooms.length} room${p.rooms.length === 1 ? '' : 's'}` : escapeHtml(lastThere(p))}</small>${changed({ place: p.place, room: null })}</span>${actionButton('edit-place', 'Edit', { small: true, data: { place: p.place } })}</div>${p.rooms.length ? `<div class="neon-core-rooms">${p.rooms.map(r => `<span>${escapeHtml(r.name)} <small>· ${escapeHtml(lastThere(r))}</small>${changed({ place: p.place, room: r.name })}</span>`).join('')}</div>` : ''}</div>`).join('');
    }

    // ----- The People tab (PL1, 0.6.10) -----
    // Everyone the pick lists offer, with what uses them, and the people you removed.
    function personUses(p, now) {
        const open = openPeople(), all = Object.values(open?.list.people || {});
        const person = p.id ? resolveIn(open.list, p.id) : null;
        const mine = person ? all.filter(x => resolveIn(open.list, x.id) === person) : [];
        const who = { ids: [...new Set(mine.flatMap(x => [x.id, ...(x.formerIds || [])]))], names: person ? allNames(person) : [p.name] };
        const out = [];
        for (const reg of chatStores.values()) {
            if (!reg.uses) continue;
            try { const record = reg.getStore()?.chats?.[open.key]; if (record) out.push(...(reg.uses(record, who) || [])); }
            catch (error) { console.warn(`[Neon Core] ${reg.label} couldn't say what it holds for someone`, error); }
        }
        const names = who.names.map(plainName);
        if (!out.length && now.entries.some(e => e.who.some(n => names.includes(plainName(n)) || (person && findIn(open.list, n).id === person.id)))) out.push('Named in a scene');
        return out.map(String).join(' · ') || 'Not used anywhere';
    }
    const personData = p => (p.id ? { id: p.id } : { name: p.name });
    function personRow(p, now, button, below = '') {
        return `<div class="neon-core-card place"><div class="neon-core-place"><span><b>${escapeHtml(p.name)}</b> <small>${p.tag}</small><small class="neon-core-uses">${escapeHtml(personUses(p, now))}</small></span>${button}</div>${below}</div>`;
    }
    function peopleTabHtml(at) {
        const listed = knownPeople(at.now), gone = knownPeople(at.now, { removed: true });
        const isGone = x => gone.some(p => (x.id ? p.id === x.id : !p.id && plainName(p.name) === plainName(x.name)));
        panelUi.removed = panelUi.removed.filter(isGone);
        return '<div class="neon-core-card"><b>People in this chat</b><p class="neon-core-note">Everyone the Neon extensions can offer you in a list. Remove takes someone out of those lists. Their texts, pregnancies and children stay.</p></div>'
            + listed.map(p => personRow(p, at.now, p.tag === 'NPC' ? actionButton('remove-person', 'Remove', { small: true, data: personData(p) }) : '')).join('')
            + (panelUi.showRemoved ? [] : panelUi.removed).map(p => `<div class="neon-core-saved"><span>${escapeHtml(p.name)} removed from the lists</span>${actionButton('put-back', 'Undo', { small: true, data: personData(p) })}</div>`).join('')
            + (gone.length ? `<div class="neon-core-card neon-core-removed"><button type="button" class="neon-core-fold" data-nc="show-removed" aria-expanded="${panelUi.showRemoved}">${fa(panelUi.showRemoved ? 'fa-caret-down' : 'fa-caret-right')} Removed (${gone.length})</button>${panelUi.showRemoved ? `<p class="neon-core-note">They stay out of the lists, even if the story mentions them again, until you put them back.</p>${gone.map(p => personRow(p, at.now, '', `<div class="neon-core-btns">${actionButton('put-back', 'Put back', { small: true, data: personData(p) })}${actionButton('delete-person', 'Delete permanently', { small: true, danger: true, data: personData(p) })}</div>`)).join('')}` : ''}</div>` : '');
    }

    // ----- The Knowledge tab (L8, 0.7.0) -----
    function knowledgeTabHtml() {
        const everyone = whoKnows({ removed: true }), unread = unreadMessages().length, next = nextToRead().length;
        // A fact just removed leaves an Undo line in its place for a moment.
        const rowsOf = p => p.facts.filter(f => !f.removed || panelUi.undoFacts.has(f.id));
        const all = everyone.filter(p => rowsOf(p).length);
        const gone = everyone.flatMap(p => p.facts.filter(f => f.removed).map(f => ({ ...f, person: p }))).sort((a, b) => b.removed - a.removed);
        const busy = finding.has(knowledgeRecord()?.key);
        const left = !unread ? 'Every message has been read.' : `${unread} message${unread === 1 ? '' : 's'} not read yet${unread > next ? `, newest first, ${next} at a time` : ''}. Finding facts asks your AI once each time.`;
        const how = f => {
            const mine = f.edited && !f.by ? ' · edited by you' : '', words = x => (SAW[x.type] ? `${SAW[x.type]}` : '');
            if (!f.from.length) return `<small>${f.by ? 'Added by you' : `Message not known${mine}`}</small>`;
            return f.from.map((x, i) => { const said = (words(x) + (i ? '' : mine)).replace(/^ · e/, 'E'); return `${said ? `<small>${said}</small>` : ''}${actionButton('goto', `Message #${x.index}`, { small: true, data: { index: x.index } })}`; }).join('');
        };
        const factRow = (text, from, buttons) => `<div class="neon-core-fact"><div>${escapeHtml(text)}</div><div class="neon-core-fact-from">${from}<span class="neon-core-fact-do">${buttons}</span></div></div>`;
        const fact = (p, f) => {
            const data = { id: f.id, person: p.id };
            if (f.removed) return `<div class="neon-core-saved"><span>Fact removed</span>${actionButton('put-fact-back', 'Undo', { small: true, data })}</div>`;
            return factRow(f.text, how(f), actionButton('edit-fact', 'Edit', { small: true, data }) + actionButton('remove-fact', 'Remove', { small: true, data }));
        };
        const person = p => {
            const open = panelUi.knows.has(p.id), more = panelUi.allFacts.has(p.id), rows = rowsOf(p).reverse(), count = rows.filter(f => !f.removed).length, older = count - FACTS_SHOWN;
            let shown = 0;
            const some = more ? rows : rows.filter(f => (f.removed ? shown < FACTS_SHOWN : ++shown <= FACTS_SHOWN));
            return `<div class="neon-core-card place"><div class="neon-core-place neon-core-knower" role="button" tabindex="0" data-nc="knows" data-id="${escapeHtml(p.id)}" aria-expanded="${open}"><span>${fa(open ? 'fa-caret-down' : 'fa-caret-right')} <b>${escapeHtml(p.name)}</b> <small>${p.tag}</small></span><small>${factCount(count)}</small></div>${open ? some.map(f => fact(p, f)).join('') + (older > 0 ? `<div class="neon-core-fact">${actionButton('all-facts', more ? 'Hide older facts' : `Show ${older} older fact${older === 1 ? '' : 's'}`, { small: true, data: { id: p.id } })}</div>` : '') : ''}</div>`;
        };
        const show = panelUi.showRemovedFacts;
        const removed = gone.length ? `<div class="neon-core-card neon-core-removed"><button type="button" class="neon-core-fold" data-nc="show-removed-facts" aria-expanded="${show}">${fa(show ? 'fa-caret-down' : 'fa-caret-right')} Removed facts (${gone.length})</button>${show ? `<p class="neon-core-note">Nobody knows these any more, and Find new facts won't add them again. Put one back, or delete it for good.</p>${gone.map(f => {
            const data = { id: f.id, person: f.person.id };
            return factRow(f.text, `<small>${escapeHtml(f.person.name)}</small>`, actionButton('put-fact-back', 'Put back', { small: true, data }) + actionButton('delete-fact', 'Delete permanently', { small: true, danger: true, data }));
        }).join('')}` : ''}</div>` : '';
        return `<div class="neon-core-card"><b>Who knows what</b><p class="neon-core-note">What each person has seen, heard or been told in this chat. Neon Digital uses it when it generates texts. The AI writing your story isn't told any of it.</p><div class="neon-core-btns">${actionButton('find-facts', busy ? 'Finding…' : 'Find new facts', { main: true, off: busy || !unread })}${actionButton('add-fact', 'Add a fact')}</div><p class="neon-core-note">${left}</p></div>`
            + (all.length ? all.map(person).join('') : '<p class="neon-core-note">Nothing here yet.</p>') + removed;
    }

    // Add a fact, Edit, and Delete permanently. Bound to the chat they were opened in.
    function openFact(field, data = {}) {
        const at = panelScene(), person = data.person ? whoKnows({ removed: true }).find(p => p.id === data.person) : null;
        const fact = person?.facts.find(f => f.id === data.id);
        if (!at || (field !== 'add-fact' && !fact)) return renderPanel();
        panelDialog = { field, key: knowledgeRecord()?.key ?? at.open.key, person, fact, text: fact?.text || '', whom: [], people: field === 'add-fact' ? knownPeople(at.now) : [], error: '' };
        renderPanelDialog();
        (panelDialogEl.querySelector?.('[data-nc-field="text"]') || panelDialogEl.querySelector?.('.neon-core-dialog'))?.focus?.();
    }
    function factDialogHtml(d) {
        const title = d.field === 'add-fact' ? 'Add a fact' : d.field === 'edit-fact' ? `Edit what ${d.person.name} knows` : 'Delete this fact permanently?';
        const box = `<label class="neon-core-field"><span>What do they know?</span><textarea class="neon-core-words" rows="${Math.min(6, Math.max(1, Math.ceil(d.text.length / 45)))}" data-nc-field="text">${escapeHtml(d.text)}</textarea></label>`;
        const left = d.people.map((p, i) => [String(i), p]).filter(([, p]) => !d.whom.includes(p)).map(([i, p]) => [i, `${p.name} (${p.tag})`]);
        const body = d.field === 'delete-fact' ? `<p>“${escapeHtml(d.fact.text)}”</p><p class="neon-core-note">This can't be undone. Your story chat isn't changed.</p>`
            : d.field === 'edit-fact' ? `${box}<p class="neon-core-note">Only changes it for ${escapeHtml(d.person.name)}. Find new facts won't change it back.</p>`
                : `${box}<div class="neon-core-field"><span>Who knows it?</span>${d.whom.length ? `<div class="neon-core-chips">${d.whom.map((p, i) => `<span class="neon-core-chip">${escapeHtml(p.name)} <span role="button" tabindex="0" data-nc="unchip" data-index="${i}" aria-label="Remove ${escapeHtml(p.name)}">×</span></span>`).join('')}</div>` : ''}<select data-nc-field="whom" aria-label="Who knows it?">${optionsHtml([['', 'Choose a person…'], ...left], '')}</select></div><p class="neon-core-note">It stays until you remove it.</p>`;
        const main = d.field === 'delete-fact' ? actionButton('delete-fact-now', 'Delete permanently', { danger: true }) : actionButton('save', 'Save', { main: true });
        return `<div class="neon-core-dialog" role="dialog" aria-label="${escapeHtml(title)}" tabindex="-1"><div class="neon-core-head"><b>${escapeHtml(title)}</b><button type="button" class="neon-core-close" data-nc="cancel" aria-label="Close">×</button></div>${body}<p class="neon-core-error" role="alert"${d.error ? '' : ' hidden'}>${escapeHtml(d.error)}</p><div class="neon-core-btns">${main}${actionButton('cancel', 'Cancel')}</div></div>`;
    }
    const isFactDialog = d => ['add-fact', 'edit-fact', 'delete-fact'].includes(d?.field);
    const nameList = names => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] || '');
    function saveFact() {
        const d = panelDialog, say = error => { d.error = error; renderPanelDialog(); };
        if (chatKey(KNOW_OWNER) !== d.key) { closePanelDialog(); return renderPanel(); }
        if (d.field === 'delete-fact') deleteFact(d.person.id, d.fact.id);
        else if (!d.text.trim()) return say('Type what they know first.');
        else if (d.field === 'edit-fact') {
            const result = editFact(d.person.id, d.fact.id, d.text);
            if (result === 'known') return say(`${d.person.name} already knows that.`);
            if (result === 'gone') toast('warning', "That fact isn't there any more, so nothing was saved.");
        } else {
            if (!d.whom.length) return say('Choose who knows it.');
            const { added, knew } = addFact(d.text, d.whom);
            if (!added.length) return say(knew.length ? `${nameList(knew)} already ${knew.length > 1 ? 'know' : 'knows'} that.` : "That couldn't be saved. Close this and try again.");
            if (knew.length) toast('info', `Added for ${nameList(added)}. ${nameList(knew)} already knew it.`);
            for (const p of whoKnows()) if (added.includes(p.name)) panelUi.knows.add(p.id);
        }
        closePanelDialog();
        renderPanel();
    }
    function moveFact({ id, person }, away) {
        if (away) panelUi.undoFacts.add(id); else panelUi.undoFacts.delete(id);
        removeFact(person, id, away);
        if (away) setTimeout(() => { if (panelUi.undoFacts.delete(id)) renderPanel(); }, UNDO_LINE_MS);
        renderPanel();
    }
    async function findFactsNow() {
        const r = await findFacts();
        if (r.status === 'failed') toast('error', r.error);
        else if (r.status === 'nothing') toast('info', 'Every message has been read.');
        else if (r.status === 'done') toast(r.added ? 'success' : 'info', `${r.added ? `${factCount(r.added)} added` : 'No new facts found'}${r.elsewhere ? ' in the chat where you started' : ''}.${r.read ? '' : ' Those messages will be read again next time.'}`);
    }

    // Delete permanently: says exactly what goes, then asks.
    function openDelete(data) {
        const who = data.id || { name: data.name }, plan = people.deletionPlan(who);
        panelDialog = { field: 'delete', key: openPeople()?.key, who, plan, name: plan.name || data.name || people.get(data.id)?.name || '' };
        renderPanelDialog();
        panelDialogEl.querySelector?.('.neon-core-dialog')?.focus?.();
    }
    function deleteDialogHtml({ plan, name, who }) {
        const title = `Delete ${name} permanently?`, list = items => `<ul class="neon-core-goes">${items.map(x => `<li>${escapeHtml(x)}</li>`).join('')}</ul>`;
        const body = plan.status === 'failed' ? `<p>${escapeHtml(plan.error)}</p><div class="neon-core-btns">${actionButton('cancel', 'Close')}</div>`
            : `<p>This deletes, in this chat only:</p>${list(plan.lines.length ? plan.lines : ['Their name in this list. Nothing else is saved about them.'])}
            ${plan.stays.length ? `<p>${escapeHtml(`${plan.stays.join(' and ')} ${plan.stays.length > 1 ? "aren't running or need" : "isn't running or needs"} an update, so what's saved there stays.`)}</p>` : ''}
            <p class="neon-core-note">Your story chat isn't changed.${who.name ? '' : ` A copy is saved in Neon Backups first. Remove that copy${plan.older ? ', and older backups of this chat,' : ''} too when you want them gone for good.`}</p>
            <div class="neon-core-btns">${actionButton('delete-now', 'Delete permanently', { danger: true })}${actionButton('cancel', 'Cancel')}</div>`;
        return `<div class="neon-core-dialog" role="dialog" aria-label="${escapeHtml(title)}" tabindex="-1"><div class="neon-core-head"><b>${escapeHtml(title)}</b><button type="button" class="neon-core-close" data-nc="cancel" aria-label="Close">×</button></div>${body}</div>`;
    }
    function deleteNow() {
        const d = panelDialog;
        if (d?.field !== 'delete') return;
        closePanelDialog();
        const result = openPeople()?.key === d.key ? people.deletePerson(d.who) : { status: 'failed', error: 'The chat has changed, so nothing was deleted.' };
        if (result.status === 'failed') toast('warning', result.error);
        else toast('success', `${d.name} was deleted.${result.group ? ' The copy is in Extensions → Neon Backups.' : ''}`);
        renderPanel();
    }
    const UNDO_LINE_MS = 10000;
    function movePerson(data, away) {
        const who = data.id || { name: data.name }, p = { id: data.id || null, name: data.name || people.get(data.id)?.name || '' };
        const result = away ? people.remove(who) : people.putBack(who);
        if (result?.status === 'failed') toast('warning', 'That could not be changed. Close the panel and try again.');
        else if (away) {
            // The Undo line is only for a wrong click: afterwards the person is in the Removed section.
            panelUi.removed.push(p);
            setTimeout(() => {
                if (!panelUi.removed.includes(p)) return;
                panelUi.removed = panelUi.removed.filter(x => x !== p);
                renderPanel();
            }, UNDO_LINE_MS);
        }
        renderPanel();
    }

    function openPlace(name) {
        const at = panelScene();
        const list = at ? placesSeen(at.now) : [];
        const p = list.find(x => plainName(x.place) === plainName(name));
        if (!p) return renderPanel();
        const d = panelDialog = { field: 'place', key: at.open.key, place: p.place, name: p.place, rooms: p.rooms.map(r => r.name), others: list.filter(x => x !== p).map(x => x.place), into: '', under: '', error: '' };
        d.others.sort((a, b) => a.localeCompare(b));
        d.rooms.forEach((r, i) => { d[`room${i}`] = r; d[`to${i}`] = 'here'; });
        renderPanelDialog();
        panelDialogEl.querySelector?.('.neon-core-dialog')?.focus?.();
    }

    function placeBodyHtml(d) {
        const others = d.others.map((p, i) => [String(i), p]);
        const box = (name, label, off = false) => `<label><span>${escapeHtml(label)}</span><input type="text" data-nc-field="${name}" value="${escapeHtml(d[name])}" autocomplete="off"${off ? ' disabled' : ''}></label>`;
        const belongs = (name, chosen, first) => selectHtml(name, 'Belongs to', [...first, ...others], chosen);
        const top = d.rooms.length || !others.length ? `<div class="neon-core-grid one">${box('name', 'Place name', d.into !== '')}</div>`
            : `<div class="neon-core-grid two">${box('name', 'Place name', d.into !== '')}${belongs('under', d.under, [['', 'On its own']])}</div>`;
        return top + d.rooms.map((r, i) => `<div class="neon-core-grid two">${box(`room${i}`, r)}${belongs(`to${i}`, d[`to${i}`], [['', 'On its own'], ['here', d.place]])}</div>`).join('')
            + (others.length && d.under === '' ? `<div class="neon-core-grid one">${selectHtml('into', `Put all of ${escapeHtml(d.place)} together with`, [['', 'Nothing'], ...others], d.into)}</div>` : '');
    }

    function savePlace() {
        const d = panelDialog, open = sceneRecord();
        const say = error => { d.error = error; renderPanelDialog(); };
        if (open?.key !== d.key) return closePanelDialog();
        const rules = open.rec.places || [];
        const list = placesSeen(readOpen(open));
        const tidy = v => String(v ?? '').replace(/[|\]\n]+/g, ' ').replace(/\s+/g, ' ').trim();
        const bad = (name, asPlace) => (!plainName(name) ? 'Every place and room needs a name.' : asPlace && name.includes(',') ? "A place's name can't have a comma in it. (What comes after a comma is the room.)" : null);
        // A name that already stands for somewhere else in this chat.
        const taken = (to, self) => { const now = namePlace(rules, to); return samePlace(now, to) || samePlace(now, self) ? null : `“${to.room || to.place}” is already an old name of ${partText('where', now)}. Choose another name, or undo that change first.`; };
        const rooms = [];
        for (const [i, room] of d.rooms.entries()) {
            const name = tidy(d[`room${i}`]), target = d[`to${i}`], from = { place: d.place, room };
            const error = bad(name, target === '');
            if (error) return say(error);
            if (target === 'here' && name === room) continue;
            const to = target === '' ? { place: name, room: null } : { place: target === 'here' ? d.place : d.others[target], room: name };
            const clash = taken(to, from);
            if (clash) return say(clash);
            const twin = target === 'here' && d.rooms.some((r, k) => k !== i && plainName(r) === plainName(name) && tidy(d[`room${k}`]) === r && d[`to${k}`] === 'here');
            rooms.push({ type: target === '' ? 'split' : target !== 'here' ? 'move' : twin ? 'combine' : 'rename', from, to });
        }
        const from = { place: d.place, room: null }, name = tidy(d.name);
        let whole = null;
        if (d.into !== '' && d.under === '') whole = { type: 'combine', from, to: { place: d.others[d.into], room: null } };
        else {
            const error = bad(name, d.under === '');
            if (error) return say(error);
            if (d.under !== '') whole = { type: 'under', from, to: { place: d.others[d.under], room: name } };
            else if (name !== d.place) whole = { type: list.some(p => plainName(p.place) === plainName(name) && plainName(name) !== plainName(d.place)) ? 'combine' : 'rename', from, to: { place: name, room: null } };
            const clash = whole && taken(whole.to, from);
            if (clash) return say(clash);
        }
        addPlaceRules(open, [rooms, whole ? [whole] : []]);
        closePanelDialog();
        renderPanel();
    }

    function answerSuggestion(id, yes) {
        const at = panelScene();
        const x = at && placeSuggestions(placesSeen(at.now), at.open.rec).find(s => s.id === id);
        if (x && yes) addPlaceRules(at.open, [[{ type: x.type, from: x.from, to: x.to }]]);
        else if (x) { at.open.rec.placesApart = [...(at.open.rec.placesApart || []), id]; save(); }
        renderPanel();
    }

    // The number on Core's button: questions waiting, without the ones you put off.
    function countQuestions() {
        const at = panelRoot ? panelScene() : null;
        coreCount = at ? at.now.questions.filter(q => !panelUi.later.has(q.id)).length : 0;
        launcher.setCount('core', coreCount);
        return at;
    }

    let panelDrawn = '';
    function renderPanel() {
        const at = countQuestions();
        if (!panelOpen()) return;
        const page = panelUi.tab === 'settings' ? settingsTabHtml() + notesListHtml(at)
            : !at ? '<div class="neon-core-card"><b>No chat is open</b><p class="neon-core-note">Open a chat to see its scene.</p></div>'
                : panelUi.tab === 'timeline' ? timelineTabHtml(at.now) : panelUi.tab === 'places' ? placesTabHtml(at) : panelUi.tab === 'people' ? peopleTabHtml(at) : panelUi.tab === 'knowledge' ? knowledgeTabHtml() : sceneTabHtml(at.now);
        const number = id => (id === 'scene' && coreCount ? ` <em class="neon-core-count">${coreCount}</em>` : '');
        const tabs = [['scene', 'Scene'], ['timeline', 'Timeline'], ['places', 'Places'], ['people', 'People'], ['knowledge', 'Knowledge'], ['settings', 'Settings']].map(([id, label]) => `<button type="button" role="tab" data-nc="tab" data-tab="${id}" aria-selected="${id === panelUi.tab}" class="${id === panelUi.tab ? 'on' : ''}">${label}${number(id)}</button>`).join('');
        const html = `<div class="neon-core-head"><div><div class="neon-core-title">Neon Core</div><div class="neon-core-sub">v${VERSION} · Story clock for this chat</div></div><button type="button" class="neon-core-close" data-nc="close" aria-label="Close">×</button></div><div class="neon-core-tabs" role="tablist">${tabs}</div>${page}`;
        if (html === panelDrawn) return; // nothing new: what you are typing stays
        panelDrawn = html;
        panelEl.innerHTML = html;
        keepPanelFocus();
    }
    // Drawing again removes the button you just pressed; the keyboard stays in the panel (Escape, and
    // SillyTavern's own shortcuts kept out).
    function keepPanelFocus() {
        const active = globalThis.document?.activeElement;
        if (active && panelRoot.contains?.(active)) return;
        (panelDialog && panelDialogEl.querySelector?.('.neon-core-dialog') || panelEl).focus?.({ preventScroll: true });
    }
    const redrawPanel = () => { panelDrawn = ''; renderPanel(); };
    function refreshPanel() {
        try { renderPanel(); } catch (error) { console.warn('[Neon Core] The panel could not be redrawn', error); }
    }

    function openPanel(tab = null) {
        if (!panelRoot) return;
        if (tab) panelUi.tab = tab;
        panelRoot.hidden = false;
        redrawPanel();
        startOfTab();
        panelEl.focus?.();
    }
    // The timeline opens at its newest entry, at the bottom; the other tabs at the top.
    const startOfTab = () => { if (panelEl) panelEl.scrollTop = panelUi.tab === 'timeline' ? panelEl.scrollHeight : 0; };
    // Older days come in above what you were reading; the last of them shows.
    function toggleOlder() {
        const below = panelEl.scrollHeight - panelEl.scrollTop, on = !showsOlder();
        setShowsOlder(on);
        renderPanel();
        if (on) panelEl.scrollTop = Math.max(0, panelEl.scrollHeight - below - (panelEl.clientHeight || 0) * 0.6); else startOfTab();
    }
    function closePanel() {
        closePanelDialog();
        panelUi.saved = [];
        panelUi.removed = [];
        panelUi.undoFacts.clear();
        if (panelRoot) panelRoot.hidden = true;
    }

    // ----- Corrections -----
    function closePanelDialog() {
        panelDialog = null;
        if (panelDialogEl) { panelDialogEl.hidden = true; panelDialogEl.innerHTML = ''; }
        if (panelOpen()) keepPanelFocus();
    }

    // from: the question this correction answers ("the date is wrong"), if any.
    function openCorrection(field, from = null) {
        const at = panelScene();
        const index = from ? from.index : at?.now.newest ?? null;
        const msg = index === null ? null : at?.open.chat[index];
        if (!msg) return;
        const r = readMessage(index, msg), s = at.now.scene;
        const value = field === 'when' ? (from ? from.suggest || from.to : s.when?.text ?? null) : s[field];
        const d = panelDialog = { field, index, key: at.open.key, mark: textMark(sceneSourceText(msg)), question: from?.id ?? null, wrote: rawPart(r, field), open: false, typed: false, error: '' };
        if (field === 'when') Object.assign(d, whenFields(value));
        else if (field === 'where') { d.text = partText('where', value) || ''; d.places = knownPlaces(at.now, at.open.rec); }
        else if (field === 'weather') { d.choice = value || NONE; d.current = value || null; d.text = ''; d.when = s.when?.text ?? null; }
        else { d.people = knownPeople(at.now); d.names = [...(value || [])]; d.text = ''; }
        renderPanelDialog();
        panelDialogEl.querySelector?.('.neon-core-dialog')?.focus?.();
    }

    // The places the story has been, newest first, rooms under their place.
    function knownPlaces(now, rec) {
        const places = [];
        const add = w => {
            if (!w?.place) return;
            let p = places.find(x => plainName(x.place) === plainName(w.place));
            if (!p) places.push(p = { place: w.place, rooms: [] });
            if (w.room && !p.rooms.some(x => plainName(x) === plainName(w.room))) p.rooms.push(w.room);
        };
        add(now.scene.where);
        for (const e of [...now.entries].reverse()) add(e.where);
        for (const n of rec.notes) if (n.type === 'fix' && n.field === 'where') add(namePlace(rec.places, n.value));
        return places;
    }

    // The bot(s), your personas in this chat, everyone else Core's list has for it, and anyone a scene has named.
    // removed: only the people taken out of the lists (PL1), newest first.
    function knownPeople(now, { removed = false } = {}) {
        const list = openPeople()?.list;
        const cards = new Set(openChatCards().map(c => c.avatar));
        const selected = list ? selectedPersonaIds(list) : [];
        const out = [];
        for (const p of list ? livePeople(list) : []) {
            if (p.unconfirmed || isRemovedPerson(p) !== removed || (isPersonaPerson(p) && !p.persona?.wrote && !selected.includes(p.id))) continue;
            out.push({ id: p.id, name: p.name, tag: isPersonaPerson(p) ? 'YOU' : p.link?.type === 'card' && cards.has(p.link.avatar) ? 'BOT' : 'NPC' });
        }
        const gone = removedNames(list).map(plainName);
        for (const name of removed ? removedNames(list) : now.entries.flatMap(e => e.who.filter(n => !isForgottenName(list, n, e.index)))) {
            if (!list || findIn(list, name).status !== 'none' || (!removed && gone.includes(plainName(name))) || out.some(p => plainName(p.name) === plainName(name))) continue;
            out.push({ id: null, name, tag: 'NPC' });
        }
        const rank = { BOT: 0, YOU: 1, NPC: 2 };
        return out.sort((a, b) => rank[a.tag] - rank[b.tag] || a.name.localeCompare(b.name));
    }
    function personFor(name, known) {
        const list = openPeople()?.list;
        const found = list ? findIn(list, name) : null;
        return known.find(p => (found?.status === 'found' && p.id === found.id) || plainName(p.name) === plainName(name)) || null;
    }

    function whenFields(text) {
        const w = parseWhen(text);
        const f = { month: '', day: '1', year: '', weekday: '', words: '', hour: '', minute: '00', ap: 'PM', base: null, ownDay: false };
        if (!w) return f;
        if (w.time !== null) Object.assign(f, { hour: String(Math.floor(w.time / 60) % 12 || 12), minute: String(w.time % 60).padStart(2, '0'), ap: w.time < 720 ? 'AM' : 'PM' });
        if (w.weekday !== undefined) f.weekday = String(w.weekday);
        if (w.kind === 'date') Object.assign(f, { month: String(w.date.m), day: String(w.date.d), year: w.date.y === null ? '' : String(w.date.y), base: w });
        else if (w.kind === 'counter' || w.kind === 'custom') Object.assign(f, { month: OTHER, words: w.kind === 'counter' ? `Day ${w.n}` : w.body });
        f.minutes = [...new Set([...Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, '0')), f.minute])].sort();
        return f;
    }
    // The weekday follows the date you choose: the real one with a year, else counted on from the reply's own.
    function fitWeekday(d) {
        if (d.month === '' || d.month === OTHER) return;
        const m = Number(d.month), day = Number(d.day), y = /^\d{4}$/.test(d.year.trim()) ? Number(d.year) : null;
        if (y !== null && isRealDate(y, m, day)) d.weekday = String(new Date(Date.UTC(y, m, day)).getUTCDay());
        else if (!d.ownDay && d.base?.weekday !== undefined) {
            const g = dateGap({ ...d.base.date, y: null }, { y: null, m, d: day });
            if (g) d.weekday = String(((d.base.weekday + g.gap) % 7 + 7) % 7);
        }
    }
    function whenValue(d) {
        const time = d.hour ? `${d.hour}:${d.minute} ${d.ap}` : '';
        const wd = d.weekday === '' ? '' : WEEKDAY_NAMES[d.weekday];
        const join = (...parts) => ({ value: parts.filter(Boolean).join(', ') || null });
        if (d.month === OTHER) return takeTime(d.words).time === null ? join(d.words.trim(), time) : join(d.words.trim());
        if (d.month === '') return join(wd, time);
        const m = Number(d.month), day = Number(d.day), year = d.year.trim();
        if (year && !/^\d{4}$/.test(year)) return { error: 'The year needs four numbers. You can also leave it empty.' };
        if (!isRealDate(year ? Number(year) : 2024, m, day)) return { error: `${MONTH_FULL[m]} ${day}${year ? `, ${year}` : ''} isn't a real date.` };
        return join(`${wd ? `${wd} ` : ''}${MONTH_NAMES[m]} ${day}`, year, time);
    }

    const optionsHtml = (list, chosen) => list.map(([v, label]) => `<option value="${escapeHtml(v)}"${String(v) === String(chosen) ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');
    const selectHtml = (name, label, list, chosen, off = false) => `<label><span>${label}</span><select data-nc-field="${name}"${off ? ' disabled' : ''}>${optionsHtml(list, chosen)}</select></label>`;

    // The drop-down under a search box: what fits what you typed, and "Add …" for something new.
    function listOptions(d) {
        const typed = d.typed ? d.text.trim() : '', key = plainName(typed);
        if (d.field === 'where') {
            const out = [];
            for (const p of d.places) {
                const rooms = p.rooms.filter(r => !key || plainName(`${p.place} ${r}`).includes(key));
                if (key && !rooms.length && !plainName(p.place).includes(key)) continue;
                out.push({ value: p.place, icon: 'fa-location-dot', label: p.place, strong: true });
                for (const r of rooms) out.push({ value: `${p.place}, ${r}`, label: r, sub: true });
            }
            const { value } = readValue('where', typed);
            if (value && !d.places.some(p => plainName(p.place) === plainName(value.place) && (!value.room || p.rooms.some(r => plainName(r) === plainName(value.room))))) out.unshift({ value: partText('where', value), label: value.room ? `Add “${value.place}” with “${value.room}”` : `Add “${value.place}”` });
            return out;
        }
        if (d.field === 'who') {
            const there = d.names.map(n => personFor(n, d.people)).filter(Boolean);
            const out = d.people.filter(p => !there.includes(p) && !d.names.some(n => plainName(n) === plainName(p.name)) && (!key || plainName(p.name).includes(key))).map(p => ({ value: p.name, label: `${p.name} (${p.tag})` }));
            if (key && !d.people.some(p => plainName(p.name) === key) && !d.names.some(n => plainName(n) === key)) out.unshift({ value: typed, label: `Add “${typed}”` });
            return out;
        }
        return [...(d.current && !WEATHERS.includes(d.current) ? [d.current] : []), ...WEATHERS].map(w => ({ value: w, icon: weatherIcon(w, w === d.current ? d.when : null), label: w }))
            .concat([{ value: NONE, icon: 'fa-temperature-half', label: 'Not set' }, { value: OTHER, icon: 'fa-temperature-half', label: 'Something else…' }]);
    }
    function listHtml(d) {
        d.options = listOptions(d);
        const on = d.field === 'weather' ? d.choice : d.field === 'where' ? d.text : null;
        return d.options.length ? d.options.map((o, i) => `<button type="button" role="option" data-nc="pick" data-index="${i}" class="${o.sub ? 'sub ' : ''}${on !== null && plainName(o.value) === plainName(on) ? 'on' : ''}">${o.icon ? fa(o.icon) : ''}${o.strong ? `<b>${escapeHtml(o.label)}</b>` : escapeHtml(o.label)}</button>`).join('')
            : `<p class="neon-core-note">${d.field === 'who' ? 'Nobody else yet. Type a name to add it.' : 'No places yet. Type one to add it.'}</p>`;
    }
    const searchHtml = (d, placeholder, label) => `<div class="neon-core-drop"><input type="text" data-nc-field="text" value="${escapeHtml(d.text)}" placeholder="${placeholder}" aria-label="${label}" autocomplete="off"><button type="button" data-nc="toggle" aria-label="Show the list">▾</button></div><div class="neon-core-list" role="listbox"${d.open ? '' : ' hidden'}>${listHtml(d)}</div>`;

    function dialogBodyHtml(d) {
        if (d.field === 'place') return placeBodyHtml(d);
        if (d.field === 'where') return `<div class="neon-core-field"><span>The right place</span>${searchHtml(d, 'Not set', 'The right place')}<p class="neon-core-note">The room is optional. To add one, type a comma after the place, then the room.</p></div>`;
        if (d.field === 'who') return `<div class="neon-core-field"><span>In the scene</span><div class="neon-core-chips">${d.names.length ? d.names.map((n, i) => `<span class="neon-core-chip">${escapeHtml(n)} (${personFor(n, d.people)?.tag || 'NPC'}) <button type="button" data-nc="unchip" data-index="${i}" aria-label="Remove ${escapeHtml(n)}">×</button></span>`).join('') : '<span class="neon-core-note">Nobody</span>'}</div></div>
            <div class="neon-core-field"><span>Add someone</span>${searchHtml(d, 'Choose or type a name', 'Add someone')}</div>`;
        if (d.field === 'weather') {
            const label = d.choice === OTHER ? 'Something else…' : d.choice === NONE ? 'Not set' : d.choice;
            return `<div class="neon-core-field"><span>The right weather</span><button type="button" class="neon-core-drop" data-nc="toggle" aria-expanded="${d.open}">${fa(weatherIcon(d.choice === OTHER ? '' : d.choice, d.when))}${escapeHtml(label)}<span class="neon-core-arrow">▾</span></button><div class="neon-core-list" role="listbox"${d.open ? '' : ' hidden'}>${listHtml(d)}</div></div>`
                + (d.choice === OTHER ? `<label class="neon-core-field"><span>In your own words</span><input type="text" data-nc-field="text" value="${escapeHtml(d.text)}"></label>` : '');
        }
        const month = selectHtml('month', 'Month', [['', 'Not set'], ...MONTH_FULL.map((m, i) => [String(i), m]), [OTHER, 'Something else…']], d.month);
        const weekday = off => `<div class="neon-core-grid one">${selectHtml('weekday', 'Weekday', [['', 'Not set'], ...WEEKDAY_FULL.map((w, i) => [String(i), w])], d.weekday, off)}</div>`;
        const time = `<div class="neon-core-grid">${selectHtml('hour', 'Hour', [['', 'Not set'], ...Array.from({ length: 12 }, (_, i) => [String(i + 1), String(i + 1)])], d.hour)}${selectHtml('minute', 'Minutes', (d.minutes || ['00']).map(m => [m, m]), d.minute, !d.hour)}${selectHtml('ap', 'AM or PM', [['AM', 'AM'], ['PM', 'PM']], d.ap, !d.hour)}</div>`;
        if (d.month === OTHER) return `<div class="neon-core-grid one">${month}<label><span>In your own words</span><input type="text" data-nc-field="words" value="${escapeHtml(d.words)}"></label></div>${time}`;
        if (d.month === '') return `<div class="neon-core-grid one">${month}</div>${weekday(false)}${time}`;
        return `<div class="neon-core-grid">${month}${selectHtml('day', 'Day', Array.from({ length: 31 }, (_, i) => [String(i + 1), String(i + 1)]), d.day)}<label><span>Year (optional)</span><input type="text" inputmode="numeric" maxlength="4" data-nc-field="year" value="${escapeHtml(d.year)}" placeholder="Not set"></label></div>
            ${weekday(/^\d{4}$/.test(d.year.trim()))}<p class="neon-core-note">With a year, Core works out the weekday for you.</p>${time}`;
    }

    function renderPanelDialog() {
        const d = panelDialog;
        if (!d) return;
        const focused = globalThis.document?.activeElement?.getAttribute?.('data-nc-field');
        const title = d.field === 'place' ? `Edit ${d.place}` : `${d.wrote || d.question ? 'Correct' : 'Set'} ${d.field === 'who' ? '' : 'the '}${PART_WORDS[d.field]}`;
        panelDialogEl.hidden = false;
        if (d.field === 'delete') { panelDialogEl.innerHTML = deleteDialogHtml(d); return keepPanelFocus(); }
        if (isFactDialog(d)) {
            panelDialogEl.innerHTML = factDialogHtml(d);
            if (focused) panelDialogEl.querySelector?.(`[data-nc-field="${focused}"]`)?.focus?.();
            return keepPanelFocus();
        }
        panelDialogEl.innerHTML = `<div class="neon-core-dialog" role="dialog" aria-label="${escapeHtml(title)}" tabindex="-1"><div class="neon-core-head"><b>${escapeHtml(title)}</b><button type="button" class="neon-core-close" data-nc="cancel" aria-label="Close">×</button></div>
            ${d.field === 'place' ? '' : `<p class="neon-core-note">${escapeHtml(d.wrote ? `Message #${d.index} says: ${d.wrote}` : `Message #${d.index} doesn't say.`)}</p>`}${dialogBodyHtml(d)}
            <p class="neon-core-error" role="alert"${d.error ? '' : ' hidden'}>${escapeHtml(d.error)}</p>
            <p class="neon-core-note">${d.field === 'place' ? "Core uses these names in this chat and tells the AI. Your chat isn't changed." : `Your chat isn't changed. Core tells the AI ${d.field === 'who' ? "who's there" : `the right ${PART_WORDS[d.field]}`} from now on.`}</p>
            <div class="neon-core-btns">${actionButton('save', 'Save', { main: true })}${actionButton('cancel', 'Cancel')}</div></div>`;
        if (focused) panelDialogEl.querySelector?.(`[data-nc-field="${focused}"]`)?.focus?.();
        keepPanelFocus();
    }
    // While you type, only the list is drawn again.
    function redrawList() {
        const el = panelDialogEl.querySelector?.('.neon-core-list');
        if (!el || !panelDialog) return;
        el.innerHTML = listHtml(panelDialog);
        el.hidden = !panelDialog.open;
    }

    function pickOption(d, option) {
        if (!option) return;
        d.open = false; d.typed = false; d.error = '';
        if (d.field === 'where') d.text = option.value;
        else if (d.field === 'weather') d.choice = option.value;
        else { d.names.push(option.value); d.text = ''; }
        renderPanelDialog();
    }

    function saveCorrection() {
        const d = panelDialog;
        if (!d) return;
        if (d.field === 'place') return savePlace();
        if (isFactDialog(d)) return saveFact();
        const say = error => { d.error = error; renderPanelDialog(); };
        const open = sceneRecord();
        const msg = open?.key === d.key ? open.chat[d.index] : null;
        if (!msg || textMark(sceneSourceText(msg)) !== d.mark) {
            closePanelDialog(); renderPanel();
            toast('warning', 'That message has changed since you opened this, so nothing was saved. Please try again.');
            return;
        }
        let value;
        if (d.field === 'when') { const v = whenValue(d); if (v.error) return say(v.error); value = v.value; }
        else if (d.field === 'where') value = d.text;
        else if (d.field === 'weather') value = d.choice === OTHER ? d.text : d.choice === NONE ? null : d.choice;
        else { const more = d.text.replace(/,/g, ' ').trim(); value = more ? [...d.names, more] : d.names; }
        if (d.question && !value) return say('Choose the right date first.');
        const result = d.question ? answerScene(d.question, 'wrong', { when: value }) : correctScene({ [d.field]: value }, { index: d.index });
        if (result.status === 'failed') return say(`Nothing was saved: ${result.error}.`);
        closePanelDialog();
        if (d.question && result.ids?.length) panelUi.saved.push({ ids: result.ids, text: `Message #${d.index}: the date is now ${value}.` });
        renderPanel();
    }

    // ----- Answers -----
    function saveAnswer(id, given) {
        const q = panelScene()?.now.questions.find(x => x.id === id);
        if (!q) return renderPanel();
        const pick = panelUi.picks[id] || {}, p = questionParts(q);
        const choice = given === 'none' ? 'length' : given || (p.length ? 'length' : pick.choice || p.options[0][0]);
        let days = null;
        if (given === 'none') days = 0;
        else if (choice === 'length') {
            const n = Number(String(pick.n ?? '').trim().replace(',', '.'));
            if (!String(pick.n ?? '').trim() || !Number.isFinite(n) || n < 0) return void toast('warning', 'Type how many days, weeks, months or years passed.');
            days = Math.round(n * LENGTH_UNITS[pick.unit || 'days']);
        }
        if (choice === 'wrong' || (choice === 'story' && !q.suggest)) return openCorrection('when', q);
        const result = answerScene(id, choice, { days });
        if (result.status === 'failed') return void toast('error', `Nothing was saved: ${result.error}.`);
        delete panelUi.picks[id];
        const what = choice === 'length' ? (days ? `${daysText(days)} passed` : 'no time passed') : choice === 'story' ? `the date is now ${q.suggest}`
            : { passed: `${daysText(q.gap)} passed`, date: `${daysText(q.gap)} passed`, flashback: "it's a flashback or a dream", right: `${q.to} is right`, yes: `the story went back to ${q.place}`, no: 'your correction stays', shift: `the date is now ${q.suggest}` }[choice];
        if (result.ids?.length) panelUi.saved.push({ ids: result.ids, text: `Message #${q.index}: ${what}.` });
        renderPanel();
    }

    function goToMessage(index) {
        closePanel();
        const run = ctx()?.executeSlashCommandsWithOptions;
        if (typeof run === 'function') Promise.resolve(run(`/chat-jump ${Number(index)}`)).catch(() => {});
        else document.querySelector?.(`#chat .mes[mesid="${Number(index)}"]`)?.scrollIntoView?.({ block: 'center' });
    }

    function onPanelClick(event) {
        if (event.target === panelRoot) return closePanel();
        const el = event.target?.closest?.('[data-nc]');
        const d = panelDialog;
        if (!el || el.hasAttribute('disabled')) {
            if (isFactDialog(d)) return;
            if (d && event.target?.matches?.('[data-nc-field="text"]') && d.field !== 'weather') { d.open = true; redrawList(); }
            else if (d?.open) { d.open = false; redrawList(); }
            return;
        }
        const { nc: action, id, index } = el.dataset;
        if (action === 'close') closePanel();
        else if (action === 'tab') { panelUi.tab = el.dataset.tab; renderPanel(); startOfTab(); }
        else if (action === 'correct') openCorrection(el.dataset.field);
        else if (action === 'undo') { undoScene(id); renderPanel(); }
        else if (action === 'undo-saved') { for (const x of panelUi.saved.splice(Number(index), 1)) x.ids.forEach(undoScene); renderPanel(); }
        else if (action === 'older') toggleOlder();
        else if (action === 'all-notes') { panelUi.allNotes = !panelUi.allNotes; renderPanel(); }
        else if (action === 'edit-place') openPlace(el.dataset.place);
        else if (action === 'undo-place') { undoPlace(id); renderPanel(); }
        else if (action === 'same-place' || action === 'apart') answerSuggestion(id, action === 'same-place');
        else if (action === 'remove-person' || action === 'put-back') movePerson(el.dataset, action === 'remove-person');
        else if (action === 'delete-person') openDelete(el.dataset);
        else if (action === 'delete-now') deleteNow();
        else if (action === 'show-removed') { panelUi.showRemoved = !panelUi.showRemoved; renderPanel(); }
        else if (action === 'find-facts') findFactsNow();
        else if (action === 'knows') { if (!panelUi.knows.delete(id)) panelUi.knows.add(id); renderPanel(); panelEl.querySelector?.(`[data-nc="knows"][data-id="${CSS.escape(id)}"]`)?.focus?.({ preventScroll: true }); }
        else if (action === 'all-facts') { if (!panelUi.allFacts.delete(id)) panelUi.allFacts.add(id); renderPanel(); }
        else if (['add-fact', 'edit-fact', 'delete-fact'].includes(action)) openFact(action, el.dataset);
        else if (action === 'delete-fact-now') saveFact();
        else if (action === 'remove-fact' || action === 'put-fact-back') moveFact(el.dataset, action === 'remove-fact');
        else if (action === 'show-removed-facts') { panelUi.showRemovedFacts = !panelUi.showRemovedFacts; renderPanel(); }
        else if (action === 'goto') goToMessage(index);
        else if (action === 'answer') saveAnswer(id, el.dataset.choice);
        else if (action === 'no-time') saveAnswer(id, 'none');
        else if (action === 'later') { panelUi.later.add(id); renderPanel(); }
        else if (action === 'show-later') { panelUi.later.clear(); renderPanel(); }
        else if (action === 'cancel') closePanelDialog();
        else if (action === 'save') saveCorrection();
        else if (d && action === 'toggle') { d.open = !d.open; if (d.field === 'weather') renderPanelDialog(); else redrawList(); }
        else if (d && action === 'pick') pickOption(d, d.options?.[Number(index)]);
        else if (d && action === 'unchip') { (d.whom || d.names).splice(Number(index), 1); renderPanelDialog(); }
    }

    // Typing keeps your place in the box; choosing from a drop-down draws the dialog again.
    function onPanelInput(event) {
        const el = event.target, data = el?.dataset || {}, d = panelDialog;
        if (data.neonCoreBar) { if (event.type === 'change') setBarShows(data.neonCoreBar, el.checked); return; }
        if (data.ncChoice) {
            if (event.type !== 'change') return;
            panelUi.picks[data.ncChoice] = { ...panelUi.picks[data.ncChoice], choice: el.value };
            renderPanel();
            return void [...(panelEl.querySelectorAll?.('[data-nc-choice]') || [])].find(x => x.dataset.ncChoice === data.ncChoice && x.value === el.value)?.focus?.();
        }
        if (data.ncLength) { panelUi.picks[data.id] = { ...panelUi.picks[data.id], [data.ncLength]: el.value }; return; }
        if (!d || !data.ncField) return;
        const name = data.ncField;
        if (name === 'whom') {
            const p = event.type === 'change' && el.value !== '' ? d.people[Number(el.value)] : null;
            if (p && !d.whom.includes(p)) { d.whom.push(p); d.error = ''; renderPanelDialog(); }
            return;
        }
        d[name] = el.value;
        if (isFactDialog(d)) return;
        // Names are typed; a drop-down can switch another box on or off.
        if (d.field === 'place') { if (event.type === 'change' && el.tagName === 'SELECT') renderPanelDialog(); return; }
        if (name === 'text') {
            if (d.field !== 'weather' && event.type === 'input') { d.typed = true; d.open = true; redrawList(); }
            return;
        }
        if (name === 'words') return;
        if (name === 'weekday') { d.ownDay = true; return; }
        fitWeekday(d);
        if (name === 'year') {
            const wd = panelDialogEl.querySelector?.('[data-nc-field="weekday"]');
            if (wd) { wd.value = d.weekday; wd.disabled = /^\d{4}$/.test(d.year.trim()); }
        } else if (event.type === 'change') renderPanelDialog();
    }

    // SillyTavern's own shortcuts (swiping with the arrow keys, Escape) stay out of the panel.
    function onPanelKey(event) {
        event.stopPropagation?.();
        const d = panelDialog;
        if ((event.key === 'Enter' || event.key === ' ') && event.target?.matches?.('[role="button"][data-nc]')) { event.preventDefault?.(); return onPanelClick(event); }
        // A fact is one line, however long: Enter saves it.
        if (event.key === 'Enter' && isFactDialog(d) && event.target?.dataset?.ncField === 'text') { event.preventDefault?.(); return saveFact(); }
        if (event.key === 'Escape') {
            if (d?.open) { d.open = false; if (d.field === 'weather') renderPanelDialog(); else redrawList(); }
            else if (d) closePanelDialog();
            else closePanel();
        } else if (event.key === 'Enter' && d && event.target?.dataset?.ncField === 'text' && d.field === 'who' && d.text.trim()) {
            event.preventDefault?.();
            const typed = plainName(d.text), options = listOptions(d);
            pickOption(d, options.find(o => plainName(o.value) === typed) || options[0]);
        }
    }

    function addCorePanel() {
        if (!document.body || document.getElementById?.('neon-core-overlay')) return;
        const root = document.createElement('div');
        root.id = 'neon-core-overlay';
        root.hidden = true;
        panelEl = document.createElement('section');
        panelEl.id = 'neon-core-panel';
        panelEl.setAttribute('tabindex', '-1');
        panelEl.setAttribute('aria-label', 'Neon Core');
        panelDialogEl = document.createElement('div');
        panelDialogEl.id = 'neon-core-dialog-layer';
        panelDialogEl.hidden = true;
        root.append(panelEl, panelDialogEl);
        document.body.appendChild(root);
        panelRoot = root;
        root.addEventListener('click', onPanelClick);
        root.addEventListener('input', onPanelInput);
        root.addEventListener('change', onPanelInput);
        root.addEventListener('keydown', onPanelKey);

        const button = document.createElement('button');
        button.id = 'neon-core-launcher';
        button.type = 'button';
        button.title = 'Open Neon Core';
        button.innerHTML = '<i class="fa-solid fa-circle-nodes" aria-hidden="true"></i><span>Core</span>';
        button.addEventListener('click', () => openPanel('scene'));
        document.body.appendChild(button);
        launcher.register({ id: 'core', order: 0, element: button });

        // The row under a reply opens the panel. Caught before SillyTavern's own click handlers (its
        // "click a message to edit it" setting).
        const onRow = event => {
            if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
            if (!event.target?.closest?.('#chat .neon-core-scene')) return;
            event.stopPropagation?.();
            event.preventDefault?.();
            openPanel('scene');
        };
        document.addEventListener?.('click', onRow, true);
        document.addEventListener?.('keydown', onRow, true);
    }
    try { addCorePanel(); }
    catch (error) { console.warn('[Neon Core] The Core panel could not be added', error); }

    // The public API. Cross-extension paths: registerModule, registerStateProvider /
    // getModuleState, getRegisteredModules, launcher, chat (K1), people (L6), scene (L7) and the 'neon-core-ready' event.
    // `state` and `save`: reserved for Core's own records (see the storage note above); unused today.
    // The settings drawer is added last, once everything it reads exists (it lists backups by their
    // extension's registered store, chatStores, declared further down than the drawer's code). Adding
    // it earlier failed on every page load with backups saved (M1 to 0.5.2). Extensions register their
    // stores later; the drawer is drawn again each time it is opened, so Restore is offered then.
    try { const c8 = compactBackups(); if (c8.converted) console.info(`[Neon Core] B2: ${c8.converted} backup${c8.converted === 1 ? '' : 's'} now saved as one compact line${c8.kept ? ` (${c8.kept} kept as they were)` : ''}.`); }
    catch (error) { console.warn('[Neon Core] Backups could not be made compact; they are kept as they are.', error); }
    try { addMigrationSettings(); }
    catch (error) { console.warn('[Neon Core] The settings drawer could not be added', error); }

    globalThis.NeonCore = Object.freeze({
        version: VERSION,
        contractVersion: CONTRACT_VERSION,
        registerModule,
        getRegisteredModules: () => [...modules.values()].map(clone),
        registerStateProvider,
        getModuleState,
        state,
        safety,
        save,
        launcher,
        migrations,
        chat,
        people,
        scene,
        branches,
        knowledge
    });

    globalThis.dispatchEvent(new CustomEvent('neon-core-ready', { detail: { version: VERSION } }));
    console.info(`[Neon Core] v${VERSION} initialized · shared safety/services active`);
})();
