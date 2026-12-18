import React, { useMemo, useState } from 'react';
import { Bot, FileText, Download, Send, Sparkles, AlertTriangle, UserCheck, Store } from 'lucide-react';
import type { Audit, AuditItem, Product, Store as StoreType, User } from '../../types';
import { calculateAuditDiscrepancy } from '../../services/api';
import { api } from '../../services/api';

interface AIReportsViewProps {
  products: Product[];
  stores: StoreType[];
  audits: Audit[];
  items: AuditItem[];
  users: User[];
}

type ChatMessage = { role: 'user' | 'assistant'; text: string };

export const AIReportsView: React.FC<AIReportsViewProps> = ({
  products,
  stores,
  audits,
  items,
  users,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [isThinking, setIsThinking] = useState(false);
  const [generatedReport, setGeneratedReport] = useState('');
  const [reportTitle, setReportTitle] = useState('');
  const [error, setError] = useState('');

  const context = useMemo(() => {
    const discrepancies = items.map((item) => {
      const result = calculateAuditDiscrepancy(item);
      return {
        auditId: item.auditId,
        productId: item.productId,
        productName: item.product.name,
        auditName: audits.find((audit) => audit.id === item.auditId)?.name || '',
        storeId: audits.find((audit) => audit.id === item.auditId)?.storeId || '',
        countedBy: item.countedByUserName || '',
        snapshotQty: item.snapshotQty,
        physicalCount: item.physicalCount,
        difference: result.difference,
        value: result.differenceValue,
        status: item.status,
        reason: item.differenceReason || '',
        photoStatus: item.photoStatus,
      };
    });

    return {
      generatedAt: new Date().toISOString(),
      summary: {
        stores: stores.length,
        products: products.length,
        audits: audits.length,
        auditItems: items.length,
        inProgressAudits: audits.filter((audit) => audit.status === 'in_progress').length,
        pendingApprovals: items.filter((item) => item.status === 'awaiting_approval').length,
        recountedItems: items.filter((item) => item.status === 'recount').length,
      },
      stores: stores.map((store) => ({ id: store.id, name: store.name, code: store.code })),
      auditors: users
        .filter((user) => user.role === 'auditor')
        .map((user) => ({ id: user.id, name: user.name, employeeId: user.employeeId })),
      audits: audits.map((audit) => ({
        id: audit.id,
        name: audit.name,
        storeId: audit.storeId,
        date: audit.date,
        status: audit.status,
        assignedAuditorIds: audit.assignedAuditorIds,
      })),
      discrepancies: discrepancies.slice(0, 1500),
    };
  }, [products, stores, audits, items, users]);

  const generateReport = async (title: string, prompt: string) => {
    setReportTitle(title);
    setGeneratedReport('');
    setError('');
    setIsThinking(true);
    try {
      const result = await api.askAI(prompt, context);
      setGeneratedReport(result.answer);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not generate the report.');
    } finally {
      setIsThinking(false);
    }
  };

  const sendChat = async () => {
    const prompt = chatInput.trim();
    if (!prompt || isThinking) return;
    setChatInput('');
    setMessages((current) => [...current, { role: 'user', text: prompt }]);
    setError('');
    setIsThinking(true);
    try {
      const result = await api.askAI(prompt, context);
      setMessages((current) => [...current, { role: 'assistant', text: result.answer }]);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not reach AI.');
    } finally {
      setIsThinking(false);
    }
  };

  const downloadReport = () => {
    if (!generatedReport) return;
    const blob = new Blob([`# ${reportTitle}\n\n${generatedReport}`], {
      type: 'text/markdown;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${reportTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const presets = [
    {
      title: 'Executive Audit Summary',
      icon: FileText,
      prompt: 'Create an executive stock audit summary. Include overall progress, approval backlog, major shortages/excesses, branch risk, and 5 prioritized management actions.',
    },
    {
      title: 'Discrepancy Risk Report',
      icon: AlertTriangle,
      prompt: 'Analyze discrepancies by value and status. Identify repeated patterns, top shortage risks, excess stock risks, and specific follow-up actions.',
    },
    {
      title: 'Auditor Performance',
      icon: UserCheck,
      prompt: 'Analyze auditor productivity and accuracy from the supplied counted-by fields and discrepancy results. Do not invent counts for missing counters.',
    },
    {
      title: 'Branch Health Review',
      icon: Store,
      prompt: 'Compare branches using supplied audit and discrepancy data. Rank branches by operational risk and explain the evidence for each ranking.',
    },
  ];

  return (
    <div className="p-4 sm:p-6 space-y-5">
      <header>
        <div className="flex items-center gap-2 text-[#0B3D91]">
          <Sparkles className="h-5 w-5" />
          <h2 className="text-xl font-black">AI Reports & Assistant</h2>
        </div>
        <p className="mt-1 text-sm text-slate-600">
          Generate management reports and ask questions about the current audit data.
        </p>
      </header>

      {error && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        {presets.map(({ title, icon: Icon, prompt }) => (
          <button
            key={title}
            type="button"
            disabled={isThinking}
            onClick={() => generateReport(title, prompt)}
            className="text-left rounded-2xl border border-violet-100 bg-white p-4 shadow-sm hover:border-violet-300 hover:bg-violet-50/40 transition disabled:opacity-50"
          >
            <Icon className="h-5 w-5 text-violet-600" />
            <p className="mt-3 font-bold text-slate-900">{title}</p>
            <p className="mt-1 text-xs text-slate-500">Generate with current audit data</p>
          </button>
        ))}
      </section>

      {reportTitle && (
        <section className="rounded-2xl border border-violet-100 bg-white shadow-sm overflow-hidden">
          <div className="flex items-center justify-between border-b border-violet-100 px-4 py-3">
            <h3 className="font-black text-[#0B3D91]">{reportTitle}</h3>
            {generatedReport && (
              <button
                type="button"
                onClick={downloadReport}
                className="inline-flex items-center gap-2 rounded-lg border border-violet-200 px-3 py-2 text-xs font-bold text-violet-700 hover:bg-violet-50"
              >
                <Download className="h-4 w-4" />
                Download
              </button>
            )}
          </div>
          <div className="p-4 min-h-32 whitespace-pre-wrap text-sm leading-6 text-slate-700">
            {isThinking && !generatedReport ? 'Generating report...' : generatedReport}
          </div>
        </section>
      )}

      <section className="rounded-2xl border border-blue-100 bg-white shadow-sm overflow-hidden">
        <div className="flex items-center gap-2 border-b border-blue-100 px-4 py-3">
          <Bot className="h-5 w-5 text-[#1D5FD1]" />
          <h3 className="font-black text-[#0B3D91]">AI Audit Chatbot</h3>
        </div>
        <div className="h-72 overflow-y-auto space-y-3 bg-slate-50/60 p-4">
          {messages.length === 0 && (
            <p className="rounded-xl border border-dashed border-slate-200 p-4 text-center text-sm text-slate-500">
              Ask, for example: “Which branch has the highest shortage value?”
            </p>
          )}
          {messages.map((message, index) => (
            <div
              key={`${message.role}-${index}`}
              className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-6 whitespace-pre-wrap ${
                message.role === 'user'
                  ? 'ml-auto bg-[#1D5FD1] text-white'
                  : 'mr-auto border border-blue-100 bg-white text-slate-700'
              }`}
            >
              {message.text}
            </div>
          ))}
          {isThinking && messages.length > 0 && (
            <div className="mr-auto rounded-2xl border border-blue-100 bg-white px-4 py-3 text-sm text-slate-500">
              Thinking...
            </div>
          )}
        </div>
        <div className="flex gap-2 border-t border-blue-100 p-3">
          <input
            value={chatInput}
            onChange={(event) => setChatInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void sendChat();
            }}
            placeholder="Ask about audits, branches, auditors, or discrepancies..."
            className="min-h-[44px] flex-1 rounded-xl border border-slate-200 px-3 text-sm focus:border-blue-400 focus:outline-none"
          />
          <button
            type="button"
            disabled={isThinking || !chatInput.trim()}
            onClick={() => void sendChat()}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[#1D5FD1] px-4 text-sm font-bold text-white disabled:opacity-50"
          >
            <Send className="h-4 w-4" />
            Send
          </button>
        </div>
      </section>
    </div>
  );
};
