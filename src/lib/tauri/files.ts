import { _invoke } from './_invoke';
import type { FileNode } from '../../types/generated/FileNode';
import type { ChatImage } from '../../types/generated/ChatImage';
import type { ChatFilePreview } from '../../types/generated/ChatFilePreview';

export type { ChatImage, ChatFilePreview };
export type { ChatFileStatus } from '../../types/generated/ChatFileStatus';

export const readChatImage = (meshId: number, nodeId: number | null, path: string) =>
  _invoke<ChatImage>('read_chat_image', { meshId, nodeId, path });

export const readChatFilePreview = (meshId: number, nodeId: number | null, path: string) =>
  _invoke<ChatFilePreview>('read_chat_file_preview', { meshId, nodeId, path });

export const openChatFileInEditor = (meshId: number, nodeId: number | null, path: string) =>
  _invoke<void>('open_chat_file_in_editor', { meshId, nodeId, path });

// File watcher
export const watchAgentNode = (nodeId: number) =>
  _invoke('watch_agent_node', { nodeId });

export const unwatchAgentNode = (nodeId: number) =>
  _invoke('unwatch_agent_node', { nodeId });

// File tree
export type { FileNode };

export const listDirectory = (path: string, maxDepth?: number) =>
  _invoke<FileNode>('list_directory', { path, maxDepth });

export const openInEditor = (path: string) =>
  _invoke('open_in_editor', { path });

export const openInFileManager = (path: string) =>
  _invoke('open_in_file_manager', { path });

export const getUserConfigDir = () =>
  _invoke<string>('get_user_config_dir');

// ── Paths & clipboard ──────────────────────────────────────────────────────
//
// `to_host_path` is a no-op for native paths and normalises WSL/Git-Bash
// variants — used by the OS file-drop paste path.
export const toHostPath = (path: string) =>
  _invoke<string>('to_host_path', { path });

/** Native clipboard read. On macOS this bypasses the WKWebView
 *  clipboard-permission popup by shelling to `pbpaste`; on other platforms it
 *  may reject, and callers fall back to `navigator.clipboard.readText()`. */
export const readClipboard = () =>
  _invoke<string>('read_clipboard');
