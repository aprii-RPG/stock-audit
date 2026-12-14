import React, { useMemo, useState } from 'react';
import type { Workbook } from 'exceljs';
import {
  BarChart3,
  Download,
  AlertTriangle,
  Clock,
  ShieldAlert,
  UserCheck,
  Package,
  Layers,
  FileDown,
  X,
} from 'lucide-react';
import type { Audit, AuditItem, Product, Store, User } from '../../types';
import { calculateAuditDiscrepancy } from '../../services/api';
import { jsPDF } from 'jspdf';
import { DifferenceBadge } from '../common/DifferenceBadge';
import {
  exportAuditedProductsByBranch,
  type AuditedProductsVarianceType,
} from '../common/AuditedProductsExportButton';
import { formatINR } from '../../utils/currency';

interface ReportsViewProps {
  products: Product[];
  stores: Store[];
  audits: Audit[];
  items: AuditItem[];
  users: User[];
}

type ReportType =
  | 'no_bin'
  | 'not_audited_n_days'
  | 'reason_loss'
  | 'auditor_accuracy'
  | 'repeat_problems';

type VarianceReportType = 'both' | 'short_excess' | 'short' | 'excess' | 'exact';
type VarianceExportFormat = 'pdf' | 'excel';

interface VarianceReportRow {
  audit: Audit;
  item: AuditItem;
  reportDate: string;
  expectedQty: number;
  difference: number;
  value: number;
}

const serializeBackupValue = (value: unknown): string | number | boolean | Date => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) return value;
  return JSON.stringify(value);
};

const addBackupSheet = (
  workbook: Workbook,
  sheetName: string,
  records: object[]
) => {
  const keys = Array.from(new Set(records.flatMap((record) => Object.keys(record))));
  const sheet = workbook.addWorksheet(sheetName);
  sheet.columns = keys.map((key) => ({
    header: key,
    key,
    width: Math.min(42, Math.max(12, key.length + 4)),
  }));
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0B3D91' },
  };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: records.length + 1, column: keys.length },
  };

  for (const record of records) {
    const recordValues = record as Record<string, unknown>;
    sheet.addRow(
      Object.fromEntries(
        keys.map((key) => [key, serializeBackupValue(recordValues[key])])
      )
    );
  }
};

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

export const ReportsView: React.FC<ReportsViewProps> = ({
  products,
  stores,
  audits,
  items,
  users,
}) => {
  const [activeReport, setActiveReport] = useState<ReportType>('no_bin');
  const [overdueDaysThreshold, setOverdueDaysThreshold] = useState<number>(60);
  const [showVarianceBranchPicker, setShowVarianceBranchPicker] = useState(false);
  const [isGeneratingVariancePdf, setIsGeneratingVariancePdf] = useState(false);
  const [variancePdfError, setVariancePdfError] = useState<string | null>(null);
  const [isGeneratingVarianceExcel, setIsGeneratingVarianceExcel] = useState(false);
  const [varianceExcelError, setVarianceExcelError] = useState<string | null>(null);
  const [varianceExportFormat, setVarianceExportFormat] = useState<VarianceExportFormat>('pdf');
  const [isGeneratingWholeBackup, setIsGeneratingWholeBackup] = useState(false);
  const [wholeBackupError, setWholeBackupError] = useState<string | null>(null);
  const [varianceFromDate, setVarianceFromDate] = useState('');
  const [varianceToDate, setVarianceToDate] = useState('');
  const [varianceReportType, setVarianceReportType] = useState<VarianceReportType>('both');
  const storesWithReportData = useMemo(() => {
    const auditStoreIds = new Map(audits.map((audit) => [audit.id, audit.storeId]));
    const storeIds = new Set<string>();
    for (const item of items) {
      if (item.physicalCount === undefined) continue;
      const storeId = auditStoreIds.get(item.auditId);
      if (storeId) {
        storeIds.add(storeId);
      }
    }
    return storeIds;
  }, [audits, items]);
  const storesWithVariance = useMemo(() => {
    const auditById = new Map(audits.map((audit) => [audit.id, audit]));
    const storeIds = new Set<string>();
    for (const item of items) {
      if (item.physicalCount === undefined) continue;
      const audit = auditById.get(item.auditId);
      if (!audit) continue;
      const countDate = getCountDate(item, audit);
      if (varianceFromDate && countDate < varianceFromDate) continue;
      if (varianceToDate && countDate > varianceToDate) continue;
      const direction = calculateAuditDiscrepancy(item).direction;
      const matchesVarianceType =
        varianceReportType === 'both'
          ? true
          : varianceReportType === 'short_excess'
            ? direction !== 'balanced'
          : varianceReportType === 'exact'
            ? direction === 'balanced'
            : direction === varianceReportType;
      if (!matchesVarianceType) continue;
      storeIds.add(audit.storeId);
    }
    return storeIds;
  }, [audits, items, varianceFromDate, varianceToDate, varianceReportType]);

  // Helper to trigger CSV/Excel export
  const downloadCSV = (filename: string, headers: string[], rows: (string | number)[][]) => {
    const csvContent =
      'data:text/csv;charset=utf-8,' +
      [headers.join(','), ...rows.map((e) => e.map((x) => `"${x}"`).join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `${filename}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Report 1: Products without bin
  const productsWithoutBin = products.filter(
    (p) => !p.defaultBin || p.defaultBin.trim().length === 0
  );

  const exportNoBinReport = () => {
    const headers = ['Product Code', 'Medicine Name', 'Pack Size', 'Company', 'Category', 'Unit Price (INR)'];
    const rows = productsWithoutBin.map((p) => [
      p.code,
      p.name,
      p.pack,
      p.company,
      p.category,
      formatINR(p.unitPrice),
    ]);
    downloadCSV('StockAudit_Products_Without_Bin', headers, rows);
  };

  // Report 2: Not audited in last N days per store
  const notAuditedProducts = products.map((prod) => {
    const lastAuditDate = prod.lastAuditedDate ? new Date(prod.lastAuditedDate) : null;
    const diffDays = lastAuditDate
      ? Math.floor((Date.now() - lastAuditDate.getTime()) / (1000 * 3600 * 24))
      : null;
    return {
      product: prod,
      lastAuditDate: prod.lastAuditedDate || 'Never audited',
      diffDays,
      isOverdue: diffDays === null || diffDays >= overdueDaysThreshold,
    };
  }).filter((x) => x.isOverdue);

  const exportNotAuditedReport = () => {
    const headers = ['Code', 'Medicine Name', 'Company', 'Last Audited Date', 'Days Overdue', 'Result'];
    const rows = notAuditedProducts.map((p) => [
      p.product.code,
      p.product.name,
      p.product.company,
      p.lastAuditDate,
      p.diffDays ?? 'Never audited',
      p.product.lastAuditedResult || 'N/A',
    ]);
    downloadCSV(`StockAudit_Overdue_${overdueDaysThreshold}_Days`, headers, rows);
  };

  // Report 3: Reason-wise loss
  const reasonMap: Record<string, { count: number; totalLoss: number }> = {};
  items.forEach((item) => {
    if (item.physicalCount !== undefined) {
      const disc = calculateAuditDiscrepancy(item);
      if (disc.direction === 'short') {
        const reason = item.differenceReason || 'theft_loss';
        if (!reasonMap[reason]) {
          reasonMap[reason] = { count: 0, totalLoss: 0 };
        }
        reasonMap[reason].count += 1;
        reasonMap[reason].totalLoss += disc.differenceValue;
      }
    }
  });

  const exportReasonLossReport = () => {
    const headers = ['Reason Code', 'Discrepancy Incidents', 'Total Financial Loss (INR)'];
    const rows = Object.entries(reasonMap).map(([k, v]) => [
      k.replace(/_/g, ' ').toUpperCase(),
      v.count,
      formatINR(v.totalLoss),
    ]);
    downloadCSV('StockAudit_Reason_Wise_Loss', headers, rows);
  };

  // Report 4: Auditor accuracy
  const auditorAccuracyList = users
    .filter((u) => u.role === 'auditor')
    .map((auditor) => {
      const auditorItems = items.filter((i) => i.countedByUserId === auditor.id);
      const totalCounted = auditorItems.length || 1;
      const exactMatches = auditorItems.filter((i) => {
        const disc = calculateAuditDiscrepancy(i);
        return disc.difference === 0;
      }).length;
      const withinTolerance = auditorItems.filter((i) => {
        const disc = calculateAuditDiscrepancy(i);
        return Math.abs(disc.difference) <= 1;
      }).length;

      return {
        auditor,
        totalCounted: auditorItems.length,
        exactMatches,
        exactMatchRate: Math.round((exactMatches / totalCounted) * 100),
        toleranceRate: Math.round((withinTolerance / totalCounted) * 100),
      };
    });

  const exportAuditorAccuracy = () => {
    const headers = ['Employee ID', 'Auditor Name', 'Total Items Counted', 'Exact Match %', 'Within Tolerance %'];
    const rows = auditorAccuracyList.map((a) => [
      a.auditor.employeeId,
      a.auditor.name,
      a.totalCounted,
      `${a.exactMatchRate}%`,
      `${a.toleranceRate}%`,
    ]);
    downloadCSV('StockAudit_Auditor_Accuracy', headers, rows);
  };

  // Report 5: Repeat-problem products (short in many audits)
  const productDiscrepancyCount: Record<string, { product: Product; shortCount: number; totalLost: number }> = {};
  items.forEach((item) => {
    const disc = calculateAuditDiscrepancy(item);
    if (disc.direction === 'short') {
      if (!productDiscrepancyCount[item.productId]) {
        productDiscrepancyCount[item.productId] = {
          product: item.product,
          shortCount: 0,
          totalLost: 0,
        };
      }
      productDiscrepancyCount[item.productId].shortCount += 1;
      productDiscrepancyCount[item.productId].totalLost += disc.differenceValue;
    }
  });

  const repeatProblemProducts = Object.values(productDiscrepancyCount)
    .sort((a, b) => b.shortCount - a.shortCount);

  const exportRepeatProblems = () => {
    const headers = ['Medicine Name', 'Company', 'Shortage Incidents', 'Total Lost Value (INR)'];
    const rows = repeatProblemProducts.map((p) => [
      p.product.name,
      p.product.company,
      p.shortCount,
      formatINR(p.totalLost),
    ]);
    downloadCSV('StockAudit_Repeat_Problem_Products', headers, rows);
  };

  const exportVariancePdf = async (storeId: string) => {
    setIsGeneratingVariancePdf(true);
    setVariancePdfError(null);
    try {
      const branchReports = new Map<string, {
        branchName: string;
        branchCode: string;
        shortages: VarianceReportRow[];
        excesses: VarianceReportRow[];
        exacts: VarianceReportRow[];
      }>();

      for (const item of items) {
        if (item.physicalCount === undefined) continue;
        const audit = audits.find((entry) => entry.id === item.auditId);
        if (!audit || audit.storeId !== storeId) continue;
        const countDate = getCountDate(item, audit);
        if (varianceFromDate && countDate < varianceFromDate) continue;
        if (varianceToDate && countDate > varianceToDate) continue;
        const discrepancy = calculateAuditDiscrepancy(item);
        const matchesVarianceType =
          varianceReportType === 'both'
            ? true
            : varianceReportType === 'short_excess'
              ? discrepancy.direction !== 'balanced'
            : varianceReportType === 'exact'
              ? discrepancy.direction === 'balanced'
              : discrepancy.direction === varianceReportType;
        if (!matchesVarianceType) continue;

        const store = stores.find((entry) => entry.id === audit.storeId);
        const branch = branchReports.get(audit.storeId) || {
          branchName: store?.name || audit.storeName || 'Unknown Branch',
          branchCode: store?.code || '',
          shortages: [],
          excesses: [],
          exacts: [],
        };

        const row = {
          audit,
          item,
          reportDate: countDate,
          expectedQty: discrepancy.expectedQty,
          difference: discrepancy.difference,
          value: discrepancy.differenceValue,
        };
        if (discrepancy.direction === 'short') branch.shortages.push(row);
        else if (discrepancy.direction === 'excess') branch.excesses.push(row);
        else branch.exacts.push(row);
        branchReports.set(audit.storeId, branch);
      }

      if (branchReports.size === 0) {
        throw new Error('No counted products are available for this report.');
      }

      const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      const margin = 12;
      const columns = [
        { title: 'Product', x: 12, width: 63 },
        { title: 'Auditor', x: 78, width: 35 },
        { title: 'Count Date', x: 116, width: 22 },
        { title: 'Bin', x: 141, width: 20 },
        { title: 'Expected', x: 164, width: 16 },
        { title: 'Physical', x: 183, width: 16 },
        { title: 'Variance Qty', x: 202, width: 23 },
        { title: 'Value (INR)', x: 228, width: 29 },
        { title: 'Status', x: 260, width: 25 },
      ];
      const formatPdfMoney = (value: number) =>
        `INR ${value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(16);
      const reportTitle =
        varianceReportType === 'both'
          ? 'Branch Shortage AND Excess AND EXACT MATCHED Report'
          : varianceReportType === 'short_excess'
            ? 'Branch Shortage AND Excess Report'
            : `Branch ${
                varianceReportType === 'short'
                  ? 'Shortage'
                  : varianceReportType === 'excess'
                    ? 'Excess'
                    : 'Exact Matched'
              } Report`;
      pdf.text(reportTitle, margin, 14);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(9);
      pdf.text(`Generated ${new Date().toLocaleString('en-IN')}`, margin, 20);
      pdf.text(
        `Count date (IST): ${varianceFromDate || 'Any'} to ${varianceToDate || 'Any'}`,
        margin,
        25
      );
      const reportBranch = branchReports.values().next().value;
      if (!reportBranch) {
        throw new Error('The selected branch has no counted products for this report.');
      }
      pdf.text(
        `${reportBranch.branchCode ? `${reportBranch.branchCode} - ` : ''}${reportBranch.branchName}`,
        pageWidth - margin,
        20,
        { align: 'right' }
      );

      let y = 35;
      const drawTableHeader = () => {
        pdf.setFillColor(11, 61, 145);
        pdf.rect(margin, y - 5, pageWidth - margin * 2, 8, 'F');
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(7.5);
        pdf.setTextColor(255, 255, 255);
        for (const column of columns) {
          pdf.text(column.title, column.x, y, { maxWidth: column.width });
        }
        pdf.setTextColor(30, 41, 59);
        pdf.setFont('helvetica', 'normal');
        y += 7;
      };
      const drawSectionTitle = (
        branchName: string,
        branchCode: string,
        kind: 'shortage' | 'excess' | 'exact',
        rows: VarianceReportRow[],
        continued = false
      ) => {
        if (y > pageHeight - 38) {
          pdf.addPage();
          y = 18;
        }
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(11);
        pdf.setTextColor(11, 61, 145);
        pdf.text(
          `${branchCode ? `${branchCode} - ` : ''}${branchName}${continued ? ' (continued)' : ''}`,
          margin,
          y
        );
        y += 6;
        const totalValue = rows.reduce((sum, row) => sum + row.value, 0);
        const totalUnits = rows.reduce((sum, row) => sum + Math.abs(row.difference), 0);
        pdf.setFontSize(9);
        pdf.setTextColor(
          kind === 'shortage' ? 190 : kind === 'excess' ? 29 : 14,
          kind === 'shortage' ? 18 : kind === 'excess' ? 78 : 116,
          kind === 'shortage' ? 60 : kind === 'excess' ? 166 : 144
        );
        pdf.text(
          `${kind === 'shortage' ? 'SHORTAGE' : kind === 'excess' ? 'EXCESS' : 'EXACT'}: ${rows.length} product(s) | ${totalUnits.toLocaleString('en-IN')} units | ${formatPdfMoney(totalValue)}`,
          margin,
          y
        );
        y += 7;
        drawTableHeader();
      };

      for (const branch of branchReports.values()) {
        const sections: [kind: 'shortage' | 'excess' | 'exact', rows: VarianceReportRow[]][] = [
          ['shortage', branch.shortages],
          ['excess', branch.excesses],
          ['exact', branch.exacts],
        ];
        for (const [kind, rows] of sections) {
          if (
            varianceReportType !== 'both' &&
            varianceReportType !== 'short_excess' &&
            (kind === 'shortage' ? 'short' : kind === 'excess' ? 'excess' : 'exact') !== varianceReportType
          ) continue;
          if (varianceReportType === 'short_excess' && kind === 'exact') continue;
          if (rows.length === 0) continue;
          rows.sort((a, b) => a.reportDate.localeCompare(b.reportDate) || a.item.product.name.localeCompare(b.item.product.name));
          drawSectionTitle(branch.branchName, branch.branchCode, kind, rows);

          for (const row of rows) {
            const productText = pdf.splitTextToSize(
              `${row.item.product.code} - ${row.item.product.name}`,
              columns[0].width
            ) as string[];
            const auditorText = pdf.splitTextToSize(row.item.countedByUserName || '-', columns[1].width) as string[];
            const binText = pdf.splitTextToSize(row.item.bin || '-', columns[3].width) as string[];
            const statusText = pdf.splitTextToSize(row.item.status.replace(/_/g, ' '), columns[8].width) as string[];
            const lineCount = Math.max(
              1,
              productText.length,
              auditorText.length,
              binText.length,
              statusText.length
            );
            const rowHeight = Math.max(7, lineCount * 3.8);
            if (y + rowHeight > pageHeight - 12) {
              pdf.addPage();
              y = 18;
              drawSectionTitle(branch.branchName, branch.branchCode, kind, rows, true);
            }

            pdf.setFillColor(
              kind === 'shortage' ? 254 : kind === 'excess' ? 219 : 240,
              kind === 'shortage' ? 226 : kind === 'excess' ? 234 : 249,
              kind === 'shortage' ? 226 : kind === 'excess' ? 254 : 255
            );
            pdf.rect(columns[6].x - 1, y - 2, columns[6].width, rowHeight - 1, 'F');
            pdf.setDrawColor(226, 232, 240);
            pdf.line(margin, y + rowHeight - 1, pageWidth - margin, y + rowHeight - 1);
            pdf.setFontSize(7);
            pdf.setTextColor(30, 41, 59);
            pdf.text(productText, columns[0].x, y + 2, { lineHeightFactor: 1.15 });
            pdf.text(auditorText, columns[1].x, y + 2, { lineHeightFactor: 1.15 });
            pdf.text(row.reportDate, columns[2].x, y + 2);
            pdf.text(binText, columns[3].x, y + 2);
            pdf.text(String(row.expectedQty), columns[4].x, y + 2);
            pdf.text(String(row.item.physicalCount), columns[5].x, y + 2);
            pdf.setFont('helvetica', 'bold');
            pdf.setTextColor(
              kind === 'shortage' ? 185 : kind === 'excess' ? 29 : 14,
              kind === 'shortage' ? 28 : kind === 'excess' ? 78 : 116,
              kind === 'shortage' ? 28 : kind === 'excess' ? 166 : 144
            );
            pdf.text(`${row.difference > 0 ? '+' : ''}${row.difference}`, columns[6].x, y + 2);
            pdf.setFont('helvetica', 'normal');
            pdf.setTextColor(30, 41, 59);
            pdf.text(formatPdfMoney(row.value), columns[7].x, y + 2);
            pdf.text(statusText, columns[8].x, y + 2);
            y += rowHeight;
          }
          y += 8;
        }
      }

      const pageCount = pdf.getNumberOfPages();
      for (let page = 1; page <= pageCount; page += 1) {
        pdf.setPage(page);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(8);
        pdf.setTextColor(100, 116, 139);
        pdf.text(`Page ${page} of ${pageCount}`, pageWidth - margin, pageHeight - 6, { align: 'right' });
      }

      const branchFileName = `${reportBranch.branchCode ? `${reportBranch.branchCode}_` : ''}${reportBranch.branchName}`
        .replace(/[^a-z0-9_-]+/gi, '_')
        .replace(/^_+|_+$/g, '');
      const typeFileName =
        varianceReportType === 'both'
          ? 'Shortage_Excess_Exact_Matched'
          : varianceReportType === 'short_excess'
            ? 'Shortage_Excess'
            : varianceReportType === 'short'
              ? 'Shortage'
              : varianceReportType === 'excess'
                ? 'Excess'
                : 'Exact';
      const dateFileName = `${varianceFromDate || 'all'}_to_${varianceToDate || 'all'}`;
      pdf.save(`StockAudit_${typeFileName}_${branchFileName}_${dateFileName}.pdf`);
    } catch (error) {
      console.error('Branch-wise shortage and excess PDF export failed', error);
      setVariancePdfError(error instanceof Error ? error.message : 'Could not create the branch-wise PDF report.');
    } finally {
      setIsGeneratingVariancePdf(false);
    }
  };

  const exportVarianceExcel = async (storeId: string) => {
    setIsGeneratingVarianceExcel(true);
    setVarianceExcelError(null);
    try {
      await exportAuditedProductsByBranch(audits, items, stores, {
        fromDate: varianceFromDate,
        toDate: varianceToDate,
        varianceType: varianceReportType as AuditedProductsVarianceType,
        storeId,
      });
    } catch (error) {
      console.error('Branch-wise shortage and excess Excel export failed', error);
      setVarianceExcelError(
        error instanceof Error ? error.message : 'Could not create the branch-wise Excel report.'
      );
    } finally {
      setIsGeneratingVarianceExcel(false);
    }
  };

  const exportWholeBackup = async () => {
    setIsGeneratingWholeBackup(true);
    setWholeBackupError(null);
    try {
      const ExcelJS = (await import('exceljs')).default;
      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'Stock Audit';
      workbook.created = new Date();

      addBackupSheet(workbook, 'Backup Metadata', [{
        generatedAt: new Date().toISOString(),
        products: products.length,
        stores: stores.length,
        audits: audits.length,
        auditItems: items.length,
        users: users.length,
      }]);
      addBackupSheet(workbook, 'Products', products);
      addBackupSheet(workbook, 'Stores', stores);
      addBackupSheet(workbook, 'Audits', audits);
      addBackupSheet(workbook, 'Audit Items', items);
      addBackupSheet(workbook, 'Users', users);

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `StockAudit_Whole_Backup_${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      console.error('Whole backup export failed', error);
      setWholeBackupError(
        error instanceof Error ? error.message : 'Could not create the whole backup.'
      );
    } finally {
      setIsGeneratingWholeBackup(false);
    }
  };

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl sm:text-2xl font-black text-[#0B3D91] tracking-tight">
            Inventory Audit Reports & Analytics
          </h2>
          <p className="text-xs sm:text-sm text-slate-500 font-medium">
            Generate compliance reports, shrink analysis, auditor accuracy, and export Excel data.
          </p>
        </div>
        <div className="flex flex-wrap items-start gap-2">
          <button
            type="button"
            onClick={() => void exportWholeBackup()}
            disabled={isGeneratingWholeBackup}
            className="inline-flex items-center gap-2 rounded-xl bg-slate-800 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-slate-900 disabled:cursor-not-allowed disabled:opacity-50 min-h-[42px]"
          >
            <Download className="h-4 w-4" />
            <span>{isGeneratingWholeBackup ? 'Creating Backup...' : 'Whole Backup'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setVarianceExcelError(null);
              setVarianceExportFormat('excel');
              setShowVarianceBranchPicker(true);
            }}
            disabled={isGeneratingVarianceExcel || storesWithReportData.size === 0}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-700 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 min-h-[42px]"
          >
            <Download className="h-4 w-4" />
            <span>{isGeneratingVarianceExcel ? 'Creating Excel...' : 'Shortage AND Excess AND EXACT MATCHED Excel by Branch'}</span>
          </button>
          <div>
            <button
              type="button"
              onClick={() => {
                setVariancePdfError(null);
                setVarianceExportFormat('pdf');
                setShowVarianceBranchPicker(true);
              }}
              disabled={isGeneratingVariancePdf || storesWithReportData.size === 0}
              className="inline-flex items-center gap-2 rounded-xl bg-[#0B3D91] px-3.5 py-2 text-xs font-bold text-white transition hover:bg-[#082e6d] disabled:cursor-not-allowed disabled:opacity-50 min-h-[42px]"
            >
              <FileDown className="h-4 w-4" />
              <span>{isGeneratingVariancePdf ? 'Creating PDF...' : 'Shortage AND Excess AND EXACT MATCHED PDF by Branch'}</span>
            </button>
            {storesWithVariance.size === 0 && (
              <p className="mt-2 text-xs text-slate-500">
                No {varianceReportType === 'both' ? 'shortage, excess, or exact matched' : varianceReportType === 'short_excess' ? 'shortage or excess' : varianceReportType === 'short' ? 'shortage' : varianceReportType === 'excess' ? 'excess' : 'exact matched'} products match the selected count dates.
              </p>
            )}
            {variancePdfError && (
              <p role="alert" className="mt-2 max-w-xs text-sm text-rose-700">
                {variancePdfError}
              </p>
            )}
            {varianceExcelError && (
              <p role="alert" className="mt-2 max-w-xs text-sm text-rose-700">
                {varianceExcelError}
              </p>
            )}
            {wholeBackupError && (
              <p role="alert" className="mt-2 max-w-xs text-sm text-rose-700">
                {wholeBackupError}
              </p>
            )}
          </div>
        </div>
      </div>

      {showVarianceBranchPicker && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
          onMouseDown={(event) => {
            if (
              event.target === event.currentTarget &&
              !isGeneratingVariancePdf &&
              !isGeneratingVarianceExcel
            ) {
              setShowVarianceBranchPicker(false);
            }
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="variance-branch-picker-title"
            className="w-full max-w-md overflow-hidden rounded-2xl border border-blue-100 bg-white shadow-2xl"
          >
            <div className="flex items-center justify-between bg-[#0B3D91] px-5 py-4 text-white">
              <div>
                <h3 id="variance-branch-picker-title" className="text-base font-black">
                  Filter {varianceExportFormat === 'pdf' ? 'PDF' : 'Excel'} Report
                </h3>
                <p className="mt-1 text-xs text-blue-100">
                  Choose count dates and variance type, then select a branch to download.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowVarianceBranchPicker(false)}
                disabled={isGeneratingVariancePdf || isGeneratingVarianceExcel}
                aria-label="Close branch selection"
                className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-blue-100 hover:bg-white/10 hover:text-white disabled:opacity-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="space-y-4 p-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-xs font-semibold text-slate-700">
                  <span>Count date from (IST)</span>
                  <input
                    type="date"
                    value={varianceFromDate}
                    max={varianceToDate || undefined}
                    onChange={(event) => setVarianceFromDate(event.target.value)}
                    className="min-h-[40px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm"
                  />
                </label>
                <label className="space-y-1 text-xs font-semibold text-slate-700">
                  <span>Count date to (IST)</span>
                  <input
                    type="date"
                    value={varianceToDate}
                    min={varianceFromDate || undefined}
                    onChange={(event) => setVarianceToDate(event.target.value)}
                    className="min-h-[40px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm"
                  />
                </label>
              </div>
              <label className="block space-y-1 text-xs font-semibold text-slate-700">
                <span>Include</span>
                <select
                  value={varianceReportType}
                  onChange={(event) => setVarianceReportType(event.target.value as VarianceReportType)}
                  className="min-h-[40px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm"
                >
                  <option value="both">Shortage AND Excess AND EXACT MATCHED</option>
                  <option value="short_excess">Shortage AND Excess</option>
                  <option value="short">Shortage only</option>
                  <option value="excess">Excess only</option>
                  <option value="exact">EXACT MATCHED</option>
                </select>
              </label>
              <div className="max-h-[38vh] space-y-2 overflow-y-auto">
                {stores.filter((store) => storesWithVariance.has(store.id)).map((store) => (
                  <button
                    key={store.id}
                    type="button"
                    disabled={isGeneratingVariancePdf || isGeneratingVarianceExcel}
                    onClick={() => {
                      setShowVarianceBranchPicker(false);
                      if (varianceExportFormat === 'pdf') {
                        void exportVariancePdf(store.id);
                      } else {
                        void exportVarianceExcel(store.id);
                      }
                    }}
                    className="flex min-h-[48px] w-full items-center justify-between rounded-xl border border-slate-200 px-4 py-3 text-left text-sm font-bold text-slate-800 transition hover:border-blue-300 hover:bg-blue-50 disabled:cursor-wait disabled:opacity-50"
                  >
                    <span>{store.code ? `${store.code} - ` : ''}{store.name}</span>
                    <FileDown className="h-4 w-4 shrink-0 text-[#1D5FD1]" />
                  </button>
                ))}
                {storesWithVariance.size === 0 && (
                  <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
                    No {varianceReportType === 'both' ? 'shortage, excess, or exact matched' : varianceReportType === 'short_excess' ? 'shortage or excess' : varianceReportType === 'short' ? 'shortage' : varianceReportType === 'excess' ? 'excess' : 'exact matched'} products found for the selected date range.
                  </p>
                )}
              </div>
            </div>
          </section>
        </div>
      )}

      {/* Report Selection Tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-blue-100 pb-2">
        <button
          onClick={() => setActiveReport('no_bin')}
          className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition min-h-[42px] ${
            activeReport === 'no_bin'
              ? 'bg-[#0B3D91] text-white shadow-xs'
              : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          Products Without Bin ({productsWithoutBin.length})
        </button>

        <button
          onClick={() => setActiveReport('not_audited_n_days')}
          className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition min-h-[42px] ${
            activeReport === 'not_audited_n_days'
              ? 'bg-[#0B3D91] text-white shadow-xs'
              : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          Not Audited in &gt;N Days
        </button>

        <button
          onClick={() => setActiveReport('reason_loss')}
          className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition min-h-[42px] ${
            activeReport === 'reason_loss'
              ? 'bg-[#0B3D91] text-white shadow-xs'
              : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          Reason-Wise Loss
        </button>

        <button
          onClick={() => setActiveReport('auditor_accuracy')}
          className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition min-h-[42px] ${
            activeReport === 'auditor_accuracy'
              ? 'bg-[#0B3D91] text-white shadow-xs'
              : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          Auditor Accuracy
        </button>

        <button
          onClick={() => setActiveReport('repeat_problems')}
          className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition min-h-[42px] ${
            activeReport === 'repeat_problems'
              ? 'bg-[#0B3D91] text-white shadow-xs'
              : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          Repeat-Problem Products
        </button>
      </div>

      {/* REPORT 1: Products Without Bin */}
      {activeReport === 'no_bin' && (
        <div className="bg-white rounded-2xl border border-blue-100 shadow-sm overflow-hidden space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900">
                Products Without Assigned Bin ({productsWithoutBin.length} Medicines)
              </h3>
              <p className="text-xs text-slate-500">
                Medicines in catalog missing fixed shelf coordinates; triggers suggestions for auditors during counting.
              </p>
            </div>
            <button
              onClick={exportNoBinReport}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold transition min-h-[42px]"
            >
              <Download className="w-4 h-4" />
              <span>Export Excel / CSV</span>
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className="bg-[#F7FAFF] text-slate-600 text-[11px] font-bold uppercase tracking-wider border-b border-blue-100">
                <tr>
                  <th className="py-3 px-3">Item Code</th>
                  <th className="py-3 px-3">Medicine Name</th>
                  <th className="py-3 px-3">Pack Size</th>
                  <th className="py-3 px-3">Company</th>
                  <th className="py-3 px-3">Category</th>
                  <th className="py-3 px-3 text-right">Unit Price</th>
                  <th className="py-3 px-3 text-center">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-medium text-slate-800">
                {productsWithoutBin.map((p) => (
                  <tr key={p.id} className="hover:bg-blue-50/30">
                    <td className="py-3 px-3 font-mono text-[#0B3D91] font-bold">{p.code}</td>
                    <td className="py-3 px-3 font-bold text-slate-900">{p.name}</td>
                    <td className="py-3 px-3 text-slate-600">{p.pack}</td>
                    <td className="py-3 px-3 text-slate-700">{p.company}</td>
                    <td className="py-3 px-3">{p.category}</td>
                    <td className="py-3 px-3 text-right font-mono font-bold">{formatINR(p.unitPrice)}</td>
                    <td className="py-3 px-3 text-center">
                      <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-amber-100 text-amber-900">
                        Needs Bin
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* REPORT 2: Not Audited in N Days */}
      {activeReport === 'not_audited_n_days' && (
        <div className="bg-white rounded-2xl border border-blue-100 shadow-sm overflow-hidden space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900">
                Medicines Overdue for Audit (&gt;{overdueDaysThreshold} Days)
              </h3>
              <p className="text-xs text-slate-500">
                High-shrinkage risk items exceeding cycle count interval frequency.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
                <span>Interval:</span>
                <select
                  value={overdueDaysThreshold}
                  onChange={(e) => setOverdueDaysThreshold(Number(e.target.value))}
                  className="bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs min-h-[38px]"
                >
                  <option value={30}>&gt; 30 Days</option>
                  <option value={60}>&gt; 60 Days</option>
                  <option value={90}>&gt; 90 Days</option>
                  <option value={120}>&gt; 120 Days</option>
                </select>
              </div>

              <button
                onClick={exportNotAuditedReport}
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold transition min-h-[42px]"
              >
                <Download className="w-4 h-4" />
                <span>Export Excel / CSV</span>
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className="bg-[#F7FAFF] text-slate-600 text-[11px] font-bold uppercase tracking-wider border-b border-blue-100">
                <tr>
                  <th className="py-3 px-3">Medicine</th>
                  <th className="py-3 px-3">Company</th>
                  <th className="py-3 px-3">Last Audited Date</th>
                  <th className="py-3 px-3 text-center">Days Overdue</th>
                  <th className="py-3 px-3">Last Result</th>
                  <th className="py-3 px-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-medium text-slate-800">
                {notAuditedProducts.map((p, idx) => (
                  <tr key={idx} className="hover:bg-blue-50/30">
                    <td className="py-3 px-3 font-bold text-slate-900">{p.product.name}</td>
                    <td className="py-3 px-3 text-slate-700">{p.product.company}</td>
                    <td className="py-3 px-3 font-mono">{p.lastAuditDate}</td>
                    <td className="py-3 px-3 text-center">
                      <span className="font-bold px-2 py-0.5 rounded text-rose-700 bg-rose-50 border border-rose-200 font-mono">
                        {p.diffDays === null ? 'Never audited' : `${p.diffDays} days`}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-xs text-slate-600">
                      {p.product.lastAuditedResult || 'Approved'}
                    </td>
                    <td className="py-3 px-3 text-right">
                      <span className="text-xs font-bold text-[#1D5FD1]">Queue for Spot Audit</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* REPORT 3: Reason-Wise Loss */}
      {activeReport === 'reason_loss' && (
        <div className="bg-white rounded-2xl border border-blue-100 shadow-sm overflow-hidden space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900">
                Root Cause Loss Analysis (Reason-Wise)
              </h3>
              <p className="text-xs text-slate-500">
                Breakdown of financial shrinkage by investigated loss justification.
              </p>
            </div>
            <button
              onClick={exportReasonLossReport}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold transition min-h-[42px]"
            >
              <Download className="w-4 h-4" />
              <span>Export Excel / CSV</span>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {Object.entries(reasonMap).map(([reason, stats]) => (
              <div
                key={reason}
                className="p-4 rounded-xl border border-slate-200 bg-slate-50/60 flex items-center justify-between"
              >
                <div>
                  <h4 className="text-sm font-bold text-slate-900 capitalize">
                    {reason.replace(/_/g, ' ')}
                  </h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {stats.count} Discrepancy Occurrence(s)
                  </p>
                </div>
                <div className="text-right">
                  <span className="text-base font-black text-rose-600 font-mono">
                    -{formatINR(stats.totalLoss)}
                  </span>
                  <span className="block text-[10px] text-slate-400 uppercase font-semibold">
                    Net Shortage
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* REPORT 4: Auditor Accuracy */}
      {activeReport === 'auditor_accuracy' && (
        <div className="bg-white rounded-2xl border border-blue-100 shadow-sm overflow-hidden space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900">
                Field Auditor Quality &amp; Accuracy Metrics
              </h3>
              <p className="text-xs text-slate-500">
                First-time physical count precision vs cutoff snapshot.
              </p>
            </div>
            <button
              onClick={exportAuditorAccuracy}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold transition min-h-[42px]"
            >
              <Download className="w-4 h-4" />
              <span>Export Excel / CSV</span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {auditorAccuracyList.map((a) => (
              <div
                key={a.auditor.id}
                className="bg-white rounded-xl border border-blue-100 p-4 shadow-2xs space-y-3"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 rounded-full bg-blue-600 text-white flex items-center justify-center font-bold text-xs">
                      {a.auditor.name.charAt(0)}
                    </div>
                    <div>
                      <h4 className="text-sm font-bold text-slate-900">{a.auditor.name}</h4>
                      <p className="text-[10px] text-slate-500">{a.auditor.employeeId}</p>
                    </div>
                  </div>
                  <span className="text-xs font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                    {a.exactMatchRate}% Exact Match
                  </span>
                </div>

                <div className="space-y-1.5 text-xs text-slate-600">
                  <div className="flex justify-between">
                    <span>Within ±1 Unit Tolerance:</span>
                    <strong className="text-slate-900">{a.toleranceRate}%</strong>
                  </div>
                  <div className="flex justify-between">
                    <span>Total Products Counted:</span>
                    <strong className="text-slate-900">{a.totalCounted}</strong>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* REPORT 5: Repeat-Problem Products */}
      {activeReport === 'repeat_problems' && (
        <div className="bg-white rounded-2xl border border-blue-100 shadow-sm overflow-hidden space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900">
                Repeat-Problem Products (Multiple Shortages)
              </h3>
              <p className="text-xs text-slate-500">
                Medicines exhibiting frequent negative variances across audits; targets for physical surveillance.
              </p>
            </div>
            <button
              onClick={exportRepeatProblems}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold transition min-h-[42px]"
            >
              <Download className="w-4 h-4" />
              <span>Export Excel / CSV</span>
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className="bg-[#F7FAFF] text-slate-600 text-[11px] font-bold uppercase tracking-wider border-b border-blue-100">
                <tr>
                  <th className="py-3 px-3">Medicine</th>
                  <th className="py-3 px-3">Company</th>
                  <th className="py-3 px-3 text-center">Shortage Incidents</th>
                  <th className="py-3 px-3 text-right">Cumulative Value Lost</th>
                  <th className="py-3 px-3 text-right">Surveillance Priority</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-medium text-slate-800">
                {repeatProblemProducts.map((p, idx) => (
                  <tr key={idx} className="hover:bg-blue-50/30">
                    <td className="py-3 px-3 font-bold text-slate-900">{p.product.name}</td>
                    <td className="py-3 px-3 text-slate-700">{p.product.company}</td>
                    <td className="py-3 px-3 text-center">
                      <span className="font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded border border-rose-200">
                        {p.shortCount} Audits Short
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right font-mono font-bold text-rose-600">
                      -{formatINR(p.totalLost)}
                    </td>
                    <td className="py-3 px-3 text-right">
                      <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded bg-rose-600 text-white">
                        High Priority
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
