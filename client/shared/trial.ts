import type { Example, Scope } from './model';

// These identities never come from the operating system. In particular,
// Notes always means Notes.exe, regardless of the order of the rules.
export function subject(scope: Scope, kind: Example) {
  switch (kind) {
    case 'regular': return { id:'editor', name:'Editor.exe', title:'夜航计划.txt · 编辑器' };
    case 'notes': return { id:'notes', name:'Notes.exe', title:'周末清单 · 便笺' };
    case 'untitled': return { id:'reader', name:'Reader.exe', title:'' };
    case 'unavailable': return null;
    // Keep the v2 IPC case for consumers simulating their first custom rule.
    case 'private': return { id:'sample', name:scope.excluded[0] ?? 'Notes.exe', title:'示例笔记' };
  }
}
