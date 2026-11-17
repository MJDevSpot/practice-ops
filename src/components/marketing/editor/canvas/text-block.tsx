'use client';

import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Bold, Italic, Link2, List, ListOrdered } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { TokenPicker } from '@/components/marketing/editor/bar/token-picker';

/**
 * A text block edited in place. Unselected it is a read-only view of the same content; selected it takes typing.
 * Output is HTML limited to what the renderer allows (paragraphs, bold, italic, underline, links, lists).
 */
export function TextBlock({ html, editable, onChange }: { html: string; editable: boolean; onChange: (html: string) => void }) {
  const last = useRef(html);
  const editor = useEditor({
    immediatelyRender: false,
    editable,
    extensions: [StarterKit.configure({
      heading: false, blockquote: false, codeBlock: false, code: false, horizontalRule: false, strike: false,
      link: { openOnClick: false, autolink: true },
    })],
    content: html,
    editorProps: { attributes: { class: 'min-h-6 outline-none [&_a]:text-navy [&_a]:underline [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1 [&_ul]:list-disc [&_ul]:pl-5', 'aria-label': 'Text block' } },
    onUpdate: ({ editor: e }) => {
      const next = e.getHTML();
      last.current = next;
      onChange(next);
    },
  });
  useEffect(() => { editor?.setEditable(editable); }, [editor, editable]);
  // Content changed from outside (restore, undo): take it, but never fight the person's own typing.
  useEffect(() => {
    if (editor && html !== last.current) { last.current = html; editor.commands.setContent(html, { emitUpdate: false }); }
  }, [editor, html]);

  if (!editor) return <div className="min-h-6" />;
  const btn = (label: string, active: boolean, run: () => void, icon: React.ReactNode) => (
    <button type="button" aria-label={label} aria-pressed={active} title={label} onMouseDown={(e) => e.preventDefault()} onClick={run}
      className={`flex size-7 items-center justify-center rounded ${active ? 'bg-navy text-white' : 'hover:bg-ink/[0.08]'}`}>{icon}</button>
  );
  return (
    <div>
      {editable && (
        <div className="mb-1 flex gap-0.5 rounded-md border border-rule bg-surface p-0.5" role="toolbar" aria-label="Text formatting">
          {btn('Bold', editor.isActive('bold'), () => editor.chain().focus().toggleBold().run(), <Bold className="size-4" aria-hidden />)}
          {btn('Italic', editor.isActive('italic'), () => editor.chain().focus().toggleItalic().run(), <Italic className="size-4" aria-hidden />)}
          {btn('Bullet list', editor.isActive('bulletList'), () => editor.chain().focus().toggleBulletList().run(), <List className="size-4" aria-hidden />)}
          {btn('Numbered list', editor.isActive('orderedList'), () => editor.chain().focus().toggleOrderedList().run(), <ListOrdered className="size-4" aria-hidden />)}
          {btn('Link', editor.isActive('link'), () => {
            const prev = String(editor.getAttributes('link').href ?? 'https://');
            const url = window.prompt('Link address (https://…, mailto: or a merge token). Leave empty to remove.', prev);
            if (url === null) return;
            if (url.trim() === '') editor.chain().focus().extendMarkRange('link').unsetLink().run();
            else editor.chain().focus().extendMarkRange('link').setLink({ href: url.trim() }).run();
          }, <Link2 className="size-4" aria-hidden />)}
          <TokenPicker compact onInsert={(t) => editor.chain().focus().insertContent({ type: 'text', text: t }).run()} />
        </div>
      )}
      <EditorContent editor={editor} />
    </div>
  );
}
