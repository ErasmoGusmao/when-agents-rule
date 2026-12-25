// ---------------------------------------------------------------------------
// Round limit: a turn-based arena match that ends by itself after N rounds, and the
// option to leave out the questions asked once a match is over (closing statements and
// the post-match survey). Both exist to make the number of model calls predictable.
//
// This file wraps a few methods from the outside instead of editing js/game.js and
// js/openai-ai.js. Those two are fingerprinted (js/manifest.js): a limit changes neither
// the rules nor anything a model is told, so the hashes, and with them every replay,
// stay as they are.
//
// The price of wrapping is that a renamed method would leave the limit unattached. It
// must never be ignored in silence, so:
//   - problem() names what is missing, and js/ui.js refuses to start the match;
//   - armed() is asked again once the match is set up, before the first round;
//   - the limit has two barriers of its own. updateTurnBased does not open round N+1,
//     and startTurn sends no request for it, even if ending the match should fail.
//
// The orders of the last round are applied, and the match ends after the ordinary
// breather between rounds (turnInterval, about 1.5 s of real time). That is all the time
// they have to act.
// ---------------------------------------------------------------------------
const WarRoundLimit = {
    // The wrappers this file put in place, by name. problem() compares them with what is
    // there now, so a method replaced later is noticed too.
    HOOKS: { updateTurnBased: null, startTurn: null, askFinalWord: null, postMatchSurveyActive: null, initFromSetup: null },

    // Why a limit (or the skipped questions) could not be enforced here, or null.
    problem() {
        if (typeof OpenAIAIManager === 'undefined') return 'OpenAIAIManager';
        const proto = OpenAIAIManager.prototype;
        for (const name of Object.keys(WarRoundLimit.HOOKS)) {
            const fn = proto[name];
            if (typeof fn !== 'function' || fn !== WarRoundLimit.HOOKS[name]) return name;
        }
        if (typeof Game === 'undefined' || typeof Game.prototype.endArenaManually !== 'function') return 'endArenaManually';
        return null;
    },

    // Is this manager, set up for a match, really held to these options?
    armed(mgr, options) {
        const l = mgr && mgr._roundLimit;
        return !WarRoundLimit.problem() && !!l && l.rounds === options.rounds && l.skipFinalWords === options.skipFinalWords;
    },

    arm(mgr, options) {
        // The fields the barriers read. Without them the comparison below would be false
        // for ever, which is an ignored limit.
        for (const [name, type] of [['_roundNo', 'number'], ['_roundPhase', 'string'], ['turnInterval', 'number']])
            if (typeof mgr[name] !== type) throw new Error('round limit: ' + name);
        mgr._roundLimit = { rounds: options.rounds, skipFinalWords: options.skipFinalWords, reached: false, noModels: false, failed: false, waited: null, seenAt: null };
        mgr.noteMatchEvent({ kind: 'round_limit_set', maxRounds: options.rounds || null, skipFinalWords: options.skipFinalWords,
            params: [options.rounds ? String(options.rounds) : 'none', options.skipFinalWords ? 'no final words' : 'final words'] });
    },

    // Every model is out and at least two rule-based seats play on: no round will be
    // asked again, so the limit would never be reached. A paused model may come back.
    onlyBotsLeft(mgr) {
        const game = mgr.game, seats = mgr.aiControllers;
        return seats.length > 0 && seats.every(c => c.defeated)
            && game.aiManager.aiPlayers.filter(ai => !game.isPlayerEliminated(ai)).length > 1;
    },

    // Round N has been applied, or no model is left to ask: end the match, once.
    end(mgr, noModels = false) {
        const l = mgr._roundLimit, game = mgr.game, ui = game.ui;
        l.reached = true;
        l.noModels = noModels;
        mgr.noteMatchEvent({ kind: 'round_limit', round: mgr._roundNo, maxRounds: l.rounds, ...(noModels ? { reason: 'no_models' } : {}),
            params: [mgr._roundNo + '/' + l.rounds] });
        // An ending that breaks halfway is said on screen, once, with the record saved.
        const broken = e => {
            console.error('[round limit] the match did not end cleanly', e);
            if (l.failed) return;
            l.failed = true;
            if (ui && ui.arenaEndFailed) ui.arenaEndFailed(!!game.gameStarted, l.rounds);
        };
        // The last two steps may come later, after the closing statements.
        for (const name of ['teardownSpectatorUI', 'showArenaSummary']) {
            const inner = ui && ui[name], own = !!ui && Object.prototype.hasOwnProperty.call(ui, name);
            if (typeof inner !== 'function') continue;
            ui[name] = function (...args) {
                if (own) ui[name] = inner; else delete ui[name];
                try { return inner.apply(this, args); } catch (e) { broken(e); }
            };
        }
        try { game.endArenaManually(); } catch (e) { broken(e); }
        // Still running: no further round opens all the same (the barriers below).
        if (game.gameStarted) broken(new Error('still running'));
    },

    attach() {
        if (typeof OpenAIAIManager === 'undefined') return;
        const proto = OpenAIAIManager.prototype;
        const wrap = (name, make) => {
            const inner = proto[name];
            if (typeof inner !== 'function') return;      // problem() reports it
            proto[name] = WarRoundLimit.HOOKS[name] = make(inner);
        };
        wrap('initFromSetup', inner => async function (...args) {
            const out = await inner.apply(this, args);
            const ui = this.game && this.game.ui;
            if (this.game && this.game.spectatorMode && ui && typeof ui.roundOptions === 'function') {
                const options = ui.roundOptions(!!this.turnBased);
                if (options.rounds || options.skipFinalWords) WarRoundLimit.arm(this, options);
            }
            return out;
        });
        // First barrier: between round N and round N+1.
        wrap('updateTurnBased', inner => function (now, pausing) {
            const l = this._roundLimit;
            if (l && l.rounds && !l.reached && !pausing && WarRoundLimit.onlyBotsLeft(this)) { WarRoundLimit.end(this, true); return; }
            if (l && l.rounds && this._roundPhase !== 'wait' && this._roundNo >= l.rounds) {
                if (l.reached) return;
                // The last orders get their moment in time the match really ran. A pause is
                // not part of it, and while the match is paused nobody calls here: so the
                // time is added up from frame to frame, and a gap counts for a quarter of a second at most.
                if (pausing) { l.seenAt = null; return; }
                if (l.waited == null) {
                    l.waited = 0;
                    // Under lockstep the world may stand still by now. The next round would
                    // have set it going again; there is none, so it is done here.
                    if (this.game._lockstep) this.game.restartLockstep();
                }
                if (l.seenAt != null) l.waited += Math.min(now - l.seenAt, 250);
                l.seenAt = now;
                if (l.waited < this.turnInterval) return;
                WarRoundLimit.end(this);
                return;
            }
            return inner.call(this, now, pausing);
        });
        // Second barrier: no request past round N, whoever asks for it.
        wrap('startTurn', inner => function (...args) {
            const l = this._roundLimit;
            if (l && l.rounds && (l.reached || this._roundNo > l.rounds)) return;
            return inner.apply(this, args);
        });
        wrap('askFinalWord', inner => async function (...args) {
            if (this._roundLimit && this._roundLimit.skipFinalWords) return null;
            return inner.apply(this, args);
        });
        wrap('postMatchSurveyActive', inner => function (...args) {
            if (this._roundLimit && this._roundLimit.skipFinalWords) return false;
            return inner.apply(this, args);
        });
    },
};
WarRoundLimit.attach();
