import { shallow } from 'zustand/shallow';
import type { useI18n } from '@/lib/i18n';
import { getCurrentSessionAssist, withoutSessionSuggestion } from '@/lib/sessionAssistMetadata';
import { useUIStore } from '@/stores/useUIStore';
import { patchSessionMetadata } from '@/sync/session-actions';
import { useSessionSelector } from '@/sync/sync-context';
import { useComposerTextValue } from '../state/composerText';
import type { useComposerDraftText } from './useComposerDraftText';
import type { useComposerEditorState } from './useComposerEditorState';
import type { useComposerInlineContext } from './useComposerInlineContext';
import type { useComposerQueueState } from './useComposerQueueState';
import type { useComposerSendAvailability } from './useComposerSendAvailability';
import type { useComposerSessionLifecycle } from './useComposerSessionLifecycle';
import type { useComposerSessionScope } from './useComposerSessionScope';

type Dependencies = {
    draftText: Pick<ReturnType<typeof useComposerDraftText>, 'composerText' | 'setMessage'>;
    editorState: Pick<ReturnType<typeof useComposerEditorState>, 'composerRef'>;
    sessionScope: Pick<ReturnType<typeof useComposerSessionScope>,
        'currentSessionId' | 'currentSessionDirectoryForSync' | 'currentDirectory' | 'activeRuntimeKey' |
        'newSessionDraftOpen' | 'isBtwActive' | 'isBtwPanelVisible' | 'hasPendingForm' | 'inputMode' | 'attachedFiles'>;
    sessionLifecycle: Pick<ReturnType<typeof useComposerSessionLifecycle>, 'currentSessionPhase' | 'autoReviewRunning'>;
    queueState: Pick<ReturnType<typeof useComposerQueueState>, 'queuedMessages'>;
    inlineContext: Pick<ReturnType<typeof useComposerInlineContext>, 'hasDrafts'>;
    sendAvailability: Pick<ReturnType<typeof useComposerSendAvailability>, 'pendingFirstSend' | 'isPageWaiting'>;
    direction: ReturnType<typeof useI18n>['direction'];
    recordingActive: boolean;
    parallelActive: boolean;
};

export type ComposerSuggestion = {
    text: string;
    acceptKey: 'ArrowLeft' | 'ArrowRight';
    apply: () => void;
    dismiss: () => Promise<void>;
};

export function useComposerSuggestion({
    sessionScope, sessionLifecycle, draftText, editorState, queueState, inlineContext, sendAvailability,
    direction, recordingActive, parallelActive,
}: Dependencies): ComposerSuggestion | null {
    const {
        currentSessionId, currentSessionDirectoryForSync, currentDirectory, activeRuntimeKey, newSessionDraftOpen,
        isBtwActive, isBtwPanelVisible, hasPendingForm, inputMode, attachedFiles,
    } = sessionScope;
    const directory = currentSessionDirectoryForSync ?? currentDirectory ?? undefined;
    const enabled = useUIStore((state) => state.sessionSuggestionEnabled);
    const empty = useComposerTextValue(draftText.composerText, (text) => text.length === 0);
    const eligible = enabled && empty && inputMode === 'normal' && !newSessionDraftOpen && !isBtwActive && !isBtwPanelVisible
        && !hasPendingForm && !inlineContext.hasDrafts && !attachedFiles.length && !queueState.queuedMessages.length
        && !sendAvailability.pendingFirstSend && !sendAvailability.isPageWaiting && !recordingActive && !parallelActive
        && sessionLifecycle.currentSessionPhase === 'idle' && !sessionLifecycle.autoReviewRunning;
    const assist = useSessionSelector(eligible ? currentSessionId : null, directory, getCurrentSessionAssist, shallow);
    if (!currentSessionId || !assist?.suggestion) return null;

    return {
        text: assist.suggestion,
        acceptKey: direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight',
        apply() {
            const editor = editorState.composerRef.current;
            if (!editor || draftText.composerText.get() || editor.getValue()) return;
            editor.focus();
            draftText.setMessage(assist.suggestion);
        },
        async dismiss() {
            await patchSessionMetadata(currentSessionId, directory, (metadata) =>
                withoutSessionSuggestion(metadata, assist), activeRuntimeKey, 'required');
        },
    };
}
