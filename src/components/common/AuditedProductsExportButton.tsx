import React, { useState } from 'react';
import { FileSpreadsheet } from 'lucide-react';
import type { Audit, AuditItem, Store } from '../../types';
import { calculateAuditDiscrepancy } from '../../services/api';

interface AuditedProductsExportButtonProps {
  audits: Audit[];
  items: AuditItem[];
  stores: Store[];
}

export type AuditedProductsVarianceType =
  | 'both'
  | 'short_excess'
  | 'short'
  | 'excess'
  | 'exact';

interface ExportAuditedProductsOptions {
  fromDate?: string;
  toDate?: string;
  varianceType?: AuditedProductsVarianceType;
  storeId?: string;
}

const getCountDate = (item: AuditItem, audit: Audit): string => {
  if (!item.countSavedAt) return audit.date.slice(0, 10);
  const date = new Date(item.countSavedAt);
  if (Number.isNaN(date.getTime())) return audit.date.slice(0, 10);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const dateParts = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
};

export const exportAuditedProductsByBranch = async (
  audits: Audit[],
  items: AuditItem[],
  stores: Store[],
  options: ExportAuditedProductsOptions = {}
) => {
  const ExcelJS = (await import('exceljs')).default;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Stock Audit';
  workbook.created = new Date();

  const branchRows = new Map<
    string,
    { branchName: string; branchCode: string; rows: { audit: Audit; item: AuditItem }[] }
  >();

  for (const item of items) {
    if (item.physicalCount === undefined) continue;
    const audit = audits.find((entry) => entry.id === item.auditId);
    if (!audit || (options.storeId && audit.storeId !== options.storeId)) continue;
    const countDate = getCountDate(item, audit);
    if (options.fromDate && countDate < options.fromDate) continue;
    if (options.toDate && countDate > options.toDate) continue;
    const discrepancy = calculateAuditDiscrepancy(item);
    if (options.varianceType) {
      const matchesVarianceType =
        options.varianceType === 'both'
          ? true
          : options.varianceType === 'short_excess'
            ? discrepancy.direction !== 'balanced'
          : options.varianceType === 'exact'
            ? discrepancy.direction === 'balanced'
            : discrepancy.direction === options.varianceType;
      if (!matchesVarianceType) continue;
    }
    const store = stores.find((entry) => entry.id === audit.storeId);
    const branchName = store?.name || audit.storeName || 'Unknown Branch';
    const branchCode = store?.code || '';
    const branch = branchRows.get(audit.storeId) || {
      branchName,
      branchCode,
      rows: [],
    };
    branch.rows.push({ audit, item });
    branchRows.set(audit.storeId, branch);
  }

  const usedSheetNames = new Set<string>();
  for (const branch of branchRows.values()) {
    const baseName = (branch.branchCode ? `${branch.branchCode} ${branch.branchName}` : branch.branchName)
      .replace(/[\\/*?:[\]]/g, '')
      .slice(0, 31) || 'Branch';
    let sheetName = baseName;
    let suffix = 2;
    while (usedSheetNames.has(sheetName)) {
      const suffixText = ` (${suffix++})`;
      sheetName = `${baseName.slice(0, 31 - suffixText.length)}${suffixText}`;
    }
    usedSheetNames.add(sheetName);

    const sheet = workbook.addWorksheet(sheetName);
    sheet.columns = [
      { header: 'Audit', key: 'audit', width: 34 },
      { header: 'Audit Date', key: 'auditDate', width: 14 },
      { header: 'Audit Status', key: 'auditStatus', width: 16 },
      { header: 'Product Code', key: 'productCode', width: 18 },
      { header: 'Product', key: 'product', width: 36 },
      { header: 'Pack', key: 'pack', width: 20 },
      { header: 'Company', key: 'company', width: 28 },
      { header: 'Bin', key: 'bin', width: 16 },
      { header: 'Snapshot Qty', key: 'snapshotQty', width: 14 },
      { header: 'Physical Count', key: 'physicalCount', width: 16 },
      { header: 'Final Difference', key: 'difference', width: 16 },
      { header: 'Item Status', key: 'itemStatus', width: 18 },
      { header: 'Audited By', key: 'auditor', width: 24 },
      { header: 'Photo', key: 'photo', width: 42 },
    ];
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0B3D91' },
    };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: branch.rows.length + 1, column: sheet.columns.length },
    };

    for (const { audit, item } of branch.rows) {
      const discrepancy = calculateAuditDiscrepancy(item);
      const row = sheet.addRow({
        audit: audit.name,
        auditDate: audit.date,
        auditStatus: audit.status,
        productCode: item.product.code,
        product: item.product.name,
        pack: item.product.pack,
        company: item.product.company,
        bin: item.bin,
        snapshotQty: item.snapshotQty,
        physicalCount: item.physicalCount,
        difference: discrepancy.difference,
        itemStatus: item.status,
        auditor: item.countedByUserName || '',
        photo: item.photoUrl
          ? {
              text: 'Open photo',
              hyperlink: new URL(item.photoUrl, window.location.origin).toString(),
              tooltip: 'Open this audited product photo',
            }
          : 'No photo',
      });
      if (item.photoUrl) {
        row.getCell('photo').font = { color: { argb: 'FF0563C1' }, underline: true };
      }
    }
  }

  if (branchRows.size === 0) {
    throw new Error('No counted products are available for the selected report filters.');
  }

  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  const branch = options.storeId
    ? branchRows.get(options.storeId)
    : undefined;
  const branchFileName = branch
    ? `${branch.branchCode ? `${branch.branchCode}_` : ''}${branch.branchName}`
      .replace(/[^a-z0-9_-]+/gi, '_')
      .replace(/^_+|_+$/g, '')
    : 'By_Branch';
  const varianceFileName = options.varianceType
    ? options.varianceType === 'both'
      ? 'Shortage_Excess_Exact_Matched'
      : options.varianceType === 'short_excess'
        ? 'Shortage_Excess'
        : options.varianceType === 'short'
          ? 'Shortage'
          : options.varianceType === 'excess'
            ? 'Excess'
            : 'Exact_Matched'
    : 'Audited_Products';
  const dateFileName = options.fromDate || options.toDate
    ? `${options.fromDate || 'all'}_to_${options.toDate || 'all'}`
    : new Date().toISOString().slice(0, 10);
  link.download = `StockAudit_${varianceFileName}_${branchFileName}_${dateFileName}.xlsx`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const AuditedProductsExportButton: React.FC<AuditedProductsExportButtonProps> = ({
  audits,
  items,
  stores,
}) => {
  const [isExporting, setIsExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const auditIds = new Set(audits.map((audit) => audit.id));
  const auditedProductCount = items.filter(
    (item) => item.physicalCount !== undefined && auditIds.has(item.auditId)
  ).length;

  const handleExport = async () => {
    setIsExporting(true);
    setExportError(null);
    try {
      await exportAuditedProductsByBranch(audits, items, stores);
    } catch (error) {
      console.error('Audited products export failed', error);
      setExportError(error instanceof Error ? error.message : 'Could not export audited products.');
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div>
      <button
        type="button"
        onClick={handleExport}
        disabled={isExporting || auditedProductCount === 0}
        className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-bold transition min-h-[42px]"
      >
        <FileSpreadsheet className="w-4 h-4" />
        <span>
          {isExporting
            ? 'Preparing Excel...'
            : `Export Audited Products by Branch (${auditedProductCount})`}
        </span>
      </button>
      {exportError && (
        <p role="alert" className="mt-2 text-sm text-rose-700">
          {exportError}
        </p>
      )}
    </div>
  );
};
