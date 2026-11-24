import { Component, ChangeDetectionStrategy, signal, inject, OnInit, computed, effect } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Design, SizePrice } from '../../models/design.model';
import { DesignService } from '../../services/design.service';
import Swal from 'sweetalert2';

const EXCEL_HEADERS = ['StyleNo', 'Color', 'Group', 'SupplierName', 'SupplierCode', 'Size', 'MRP', 'WSP', 'CostPrice', 'Barcode', 'SleeveType', 'FabricDescription'];
const REQUIRED_HEADERS = ['StyleNo', 'Size', 'MRP', 'WSP', 'Barcode'];
// Bulk price update of EXISTING design sizes, matched by Barcode. Only Barcode is
// required; each price column is optional and a blank cell leaves that price as is.
const PRICE_UPDATE_HEADERS = ['StyleNo', 'Color', 'Size', 'SleeveType', 'Barcode', 'MRP', 'WSP', 'CostPrice'];
const EXPORT_HEADERS = ['ID', 'StyleNo', 'Color', 'Group', 'SupplierName', 'SupplierCode', 'Size', 'MRP', 'WSP', 'CostPrice', 'Barcode', 'SleeveType', 'FabricDescription', 'CreatedAt', 'UpdatedAt'];

type ViewMode = 'list' | 'form';

const EMPTY_DESIGN: Omit<Design, 'id'> = {
  styleNo: '',
  color: '',
  sizes: [{ size: 'M', price: 0, WSP: 0, costPrice: 0, BARCODE: '', sleeveType: null, fabricType: ''}],
  group: '',
  supplierName: '',
  supplierCode: '',
  imageUrl: ''
};

@Component({
  selector: 'app-design-master',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './design-master.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DesignMasterComponent implements OnInit {
    private designService = inject(DesignService);

    designs = signal<Design[]>([]);
    mode = signal<ViewMode>('list');
    editableDesign = signal<Design | Omit<Design, 'id'>>(EMPTY_DESIGN);
    isEditMode = computed(() => 'id' in this.editableDesign());

    // --- Image Upload State ---
    selectedImageFile = signal<File | null>(null);
    imagePreviewUrl = signal<string | null>(null);
    isSaving = signal(false);

    // --- Pagination and Filtering State ---
    searchTerm = signal('');
    /** List filter: only designs with at least one size lacking a cost price. */
    missingCostOnly = signal(false);
    currentPage = signal(1);
    itemsPerPage = signal(10);

    /** Design-size count still lacking a cost price (stock value reports treat them as 0). */
    missingCostSizeCount = computed(() =>
        this.designs().reduce((n, d) => n + (d.sizes ?? []).filter(s => !this.hasCostPrice(s)).length, 0)
    );

    filteredDesigns = computed(() => {
        const term = this.searchTerm().toLowerCase();
        const base = this.missingCostOnly()
            ? this.designs().filter(d => (d.sizes ?? []).some(s => !this.hasCostPrice(s)))
            : this.designs();
        if (!term) {
            return base;
        }
        return base.filter(design =>
            this.safeLower(design.styleNo).includes(term) ||
            this.safeLower(design.color).includes(term) ||
            this.safeLower(design.group).includes(term) ||
            this.safeLower(design.supplierName).includes(term) ||
            this.safeLower(design.supplierCode).includes(term)
        );
    });

    hasCostPrice(size: SizePrice | undefined): boolean {
        return (Number(size?.costPrice) || 0) > 0;
    }

    countMissingCost(design: Design): number {
        return (design.sizes ?? []).filter(s => !this.hasCostPrice(s)).length;
    }

    /** "250" / "200 - 260" summary of a design's per-size prices for the list. */
    priceSummary(design: Design, field: 'price' | 'WSP' | 'costPrice'): string {
        const values = (design.sizes ?? []).map(s => Number(s[field]) || 0).filter(v => v > 0);
        if (!values.length) return '-';
        const min = Math.min(...values), max = Math.max(...values);
        const fmt = (n: number) => n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
        return min === max ? fmt(min) : `${fmt(min)} - ${fmt(max)}`;
    }

    toggleMissingCostOnly(value: boolean) {
        this.missingCostOnly.set(value);
        this.currentPage.set(1);
    }

    private safeLower(value: any): string {
        return (value ?? '').toString().toLowerCase();
    }

    totalPages = computed(() => Math.ceil(this.filteredDesigns().length / this.itemsPerPage()));

    paginatedDesigns = computed(() => {
        const startIndex = (this.currentPage() - 1) * this.itemsPerPage();
        return this.filteredDesigns().slice(startIndex, startIndex + this.itemsPerPage());
    });

    constructor() {
        // Clamps currentPage back into range after filtering shrinks the result
        // set — moved out of paginatedDesigns() since writing to a signal from
        // inside a computed() that also reads it is a memoization-defeating
        // anti-pattern (and unsupported by Angular's computed() contract).
        effect(() => {
            const startIndex = (this.currentPage() - 1) * this.itemsPerPage();
            if (startIndex >= this.filteredDesigns().length && this.currentPage() > 1) {
                this.currentPage.set(this.totalPages() || 1);
            }
        });
    }

    ngOnInit() {
        this.loadDesigns();
    }

    loadDesigns() {
        Swal.fire({
            title: 'Loading Design...',
            allowOutsideClick: false,
            didOpen: () => Swal.showLoading()
        });

        this.designService.getDesigns().subscribe({
            next: (data) => {
                this.designs.set(data);
                Swal.close()
            },
            error: (err) => {
                Swal.close()
                Swal.fire('Error', 'Failed to load designs', 'error');
            }
        });
        
    }

    showAddForm() {
        this.editableDesign.set(JSON.parse(JSON.stringify(EMPTY_DESIGN))); // Deep copy
        this.selectedImageFile.set(null);
        this.imagePreviewUrl.set(null);
        this.mode.set('form');
    }

    showEditForm(design: Design) {
        this.editableDesign.set(JSON.parse(JSON.stringify(design))); // Deep copy to isolate form state
        this.selectedImageFile.set(null);
        this.imagePreviewUrl.set(design.imageUrl ?? null);
        this.mode.set('form');
    }

    onImageSelected(event: Event) {
        const input = event.target as HTMLInputElement;
        const file = input.files?.[0];
        if (!file) return;

        if (!file.type.startsWith('image/')) {
            Swal.fire({ icon: 'error', title: 'Invalid File', text: 'Please select an image file.' });
            input.value = '';
            return;
        }

        this.selectedImageFile.set(file);
        this.imagePreviewUrl.set(URL.createObjectURL(file));
    }

    removeImage() {
        this.selectedImageFile.set(null);
        this.imagePreviewUrl.set(null);
        this.editableDesign.update(design => ({ ...design, imageUrl: '' }));
    }

    async saveDesign()
    {
        if (this.isSaving()) return; // guard against duplicate submits from a slow save still in flight
        this.isSaving.set(true);

        const designData = this.editableDesign();
        const wasEditMode = this.isEditMode();
        const imageFile = this.selectedImageFile();

        try
        {
            Swal.fire({
                title: wasEditMode ? 'Updating Design...' : 'Creating Design...',
                allowOutsideClick: false,
                didOpen: () => Swal.showLoading()
            })

            // Save the design's own fields first — this must not block on (or be lost
            // to) a slow/failing image upload, which goes to a separate Storage service
            // and can legitimately take much longer or fail independently of Firestore.
            let designId: string;
            if (wasEditMode) {
                designId = (designData as Design).id!;
                await this.designService.updateDesign(designData as Design);
            } else {
                designId = await this.designService.createDesign(designData);
            }

            let imageWarning = '';
            if (imageFile) {
                Swal.update({ title: 'Uploading Image...' });
                try {
                    const imageUrl = await this.designService.uploadDesignImage(imageFile);
                    await this.designService.updateDesignImageUrl(designId, imageUrl);
                } catch (imgErr: any) {
                    imageWarning = 'Design saved, but the image could not be uploaded. You can try again from Edit.';
                }
            }

            await Swal.fire({
                icon: imageWarning ? 'warning' : 'success',
                title: imageWarning ? 'Saved' : (wasEditMode ? 'Updated!' : 'Created!'),
                text: imageWarning || `Design ${wasEditMode ? 'updated' : 'created'} successfully`,
                timer: imageWarning ? undefined : 2000,
                showConfirmButton: !!imageWarning
            });
            this.loadDesigns();
            this.switchToListView();
        }
        catch (error)
        {
            Swal.fire({
            icon: 'error',
            title: 'Error',
            text: error.message
            });
        }
        finally
        {
            this.isSaving.set(false);
        }
    }

    async deleteDesign(design: Design) {
        const result = await Swal.fire({
            title: 'Are you sure?',
            text: `Delete Design No "${design.styleNo}"?`,
            icon: 'warning',
            showCancelButton: true,
            confirmButtonColor: '#dc2626',
            cancelButtonColor: '#6b7280',
            confirmButtonText: 'Yes, delete it',
            cancelButtonText: 'Cancel'
        });

        if (!result.isConfirmed) return;

        try {
            Swal.fire({
                title: 'Deleting...',
                allowOutsideClick: false,
                didOpen: () => Swal.showLoading()
            });

            await this.designService.deleteDesign(design.id);

            await Swal.fire({
                icon: 'success',
                title: 'Deleted!',
                text: 'Client deleted successfully',
                timer: 2000,
                showConfirmButton: false
            });
            this.loadDesigns()
            if (this.paginatedDesigns().length === 0 && this.currentPage() > 1) {
                this.currentPage.update(p => p - 1);
            }

        } catch (error) {
            console.error(error);
            Swal.fire({
                icon: 'error',
                title: 'Error',
                text: 'Failed to delete client'
            });
        }
    }

    cancel() {
        this.switchToListView();
    }

    private switchToListView() {
        this.editableDesign.set(EMPTY_DESIGN);
        this.selectedImageFile.set(null);
        this.imagePreviewUrl.set(null);
        this.mode.set('list');
    }

    addSize() {
        this.editableDesign.update(design => {
        const firstFabricType = design.sizes[0]?.fabricType || '';
        const newSizes: SizePrice[] = [...design.sizes, { size: '', price: 0, WSP: 0, costPrice: 0, BARCODE: '', sleeveType: 'Full', fabricType: firstFabricType }];
        return { ...design, sizes: newSizes };
        });
    }

    removeSize(index: number) {
        this.editableDesign.update(design => {
            if (design.sizes.length <= 1) {
                Swal.fire({
                    icon: 'error',
                    title: 'Error',
                    text: 'A design must have at least one size.'
                });
                return design;
            };
            const newSizes = design.sizes.filter((_, i) => i !== index);
            return { ...design, sizes: newSizes };
        });
    }

    trackByIndex(index: number) {
        return index;
    }

    // --- Excel Import / Export ---

    async downloadSampleExcel() {
        try {
            const XLSX = await import('xlsx');
            const rows = [
                EXCEL_HEADERS,
                ['STYLE001', 'Red', 'CASUAL SHIRTS', 'ABC Textiles', 'SUP001', 'S', 500, 350, 250, '1234567890128', 'Full', 'CASUALSHIRT CHECKS FS'],
                ['STYLE001', 'Red', 'CASUAL SHIRTS', 'ABC Textiles', 'SUP001', 'M', 500, 350, 250, '1234567890135', 'Full', 'CASUALSHIRT CHECKS FS'],
                ['STYLE001', 'Red', 'CASUAL SHIRTS', 'ABC Textiles', 'SUP001', 'L', 500, 350, 250, '1234567890142', 'Half', 'CASUALSHIRT CHECKS FS'],
                ['STYLE002', 'Blue', 'Jeans', 'XYZ Denim Co', 'SUP002', '32', 1200, 900, 650, '9876543210987', '', 'DENIM JEANS SLIM FIT'],
                ['STYLE002', 'Blue', 'Jeans', 'XYZ Denim Co', 'SUP002', '34', 1200, 900, 650, '9876543210994', '', 'DENIM JEANS SLIM FIT'],
            ];
            const ws = XLSX.utils.aoa_to_sheet(rows);
            ws['!cols'] = [
                { wch: 15 }, { wch: 12 }, { wch: 18 }, { wch: 18 }, { wch: 14 }, { wch: 8 },
                { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 18 }, { wch: 12 }, { wch: 30 },
            ];
            const wb = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(wb, ws, 'Designs');
            XLSX.writeFile(wb, 'Design_Import_Template.xlsx');
        } catch {
            Swal.fire({ icon: 'error', title: 'Download Failed', text: 'Could not generate sample file.' });
        }
    }

    async exportDesignsToExcel() {
        const designs = this.designs();
        if (designs.length === 0) {
            Swal.fire({ icon: 'info', title: 'No Data', text: 'There are no designs to export.' });
            return;
        }

        try {
            const XLSX = await import('xlsx');
            const rows: any[][] = [EXPORT_HEADERS];

            for (const design of designs) {
                const sizes = design.sizes?.length ? design.sizes : [{} as SizePrice];
                for (const size of sizes) {
                    rows.push([
                        design.id ?? '',
                        design.styleNo ?? '',
                        design.color ?? '',
                        design.group ?? '',
                        design.supplierName ?? '',
                        design.supplierCode ?? '',
                        size.size ?? '',
                        size.price ?? '',
                        size.WSP ?? '',
                        size.costPrice ?? '',
                        size.BARCODE ?? '',
                        size.sleeveType ?? '',
                        size.fabricType ?? '',
                        this.formatTimestamp(design.createdAt),
                        this.formatTimestamp(design.updatedAt),
                    ]);
                }
            }

            const ws = XLSX.utils.aoa_to_sheet(rows);
            ws['!cols'] = [
                { wch: 22 }, { wch: 15 }, { wch: 12 }, { wch: 18 }, { wch: 18 }, { wch: 14 }, { wch: 8 },
                { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 18 }, { wch: 12 }, { wch: 30 },
                { wch: 20 }, { wch: 20 },
            ];
            const wb = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(wb, ws, 'Designs');
            const timestamp = this.formatTimestamp(null, true);
            XLSX.writeFile(wb, `Design_Master_Export_${timestamp}.xlsx`);
        } catch (err) {
            console.error(err);
            Swal.fire({ icon: 'error', title: 'Export Failed', text: 'Could not generate the export file.' });
        }
    }

    private formatTimestamp(value: any, forFilename = false): string {
        let date: Date | null = null;
        if (forFilename) {
            date = new Date();
        } else if (value?.toDate) {
            date = value.toDate();
        } else if (value?.seconds != null) {
            date = new Date(value.seconds * 1000);
        } else if (value) {
            const parsed = new Date(value);
            if (!isNaN(parsed.getTime())) date = parsed;
        }

        if (!date) return '';

        const pad = (n: number) => String(n).padStart(2, '0');
        const datePart = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
        if (forFilename) {
            return `${datePart}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
        }
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }

    async onFileSelected(event: Event) {
        const input = event.target as HTMLInputElement;
        if (!input.files?.length) return;

        const file = input.files[0];
        if (!file.name.match(/\.(xlsx|xls)$/i)) {
            Swal.fire({ icon: 'error', title: 'Invalid File', text: 'Please upload a valid Excel file (.xlsx or .xls).' });
            return;
        }

        Swal.fire({ title: 'Reading file…', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

        try {
            const XLSX = await import('xlsx');
            const buffer = await file.arrayBuffer();
            const wb = XLSX.read(new Uint8Array(buffer), { type: 'array' });
            const ws = wb.Sheets[wb.SheetNames[0]];
            const rawData: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
            Swal.close();

            if (rawData.length < 2) {
                Swal.fire({ icon: 'error', title: 'Empty File', text: 'The Excel file has no data rows.' });
                return;
            }

            const { designs, errors } = this.parseExcelData(rawData);

            if (errors.length > 0 && designs.length === 0) {
                await Swal.fire({
                    icon: 'error',
                    title: 'Validation Failed',
                    html: `<div class="text-left"><p class="font-semibold mb-2">All rows have errors:</p><ul class="list-disc pl-4 space-y-1 text-sm max-h-60 overflow-y-auto">${errors.map(e => `<li>${e}</li>`).join('')}</ul></div>`,
                });
                return;
            }

            const errorSection = errors.length > 0
                ? `<div class="mt-3 text-left border-t pt-3"><p class="text-yellow-700 font-semibold text-sm">${errors.length} row(s) skipped:</p><ul class="list-disc pl-4 space-y-1 text-xs text-yellow-600 max-h-32 overflow-y-auto mt-1">${errors.map(e => `<li>${e}</li>`).join('')}</ul></div>`
                : '';
            const totalSizes = designs.reduce((acc, d) => acc + d.sizes.length, 0);

            const result = await Swal.fire({
                icon: 'info',
                title: 'Import Preview',
                html: `<div class="text-center"><p class="text-lg font-semibold text-green-700">${designs.length} design(s) ready to import</p><p class="text-sm text-gray-500 mt-1">${totalSizes} total size variation(s)</p>${errorSection}</div>`,
                showCancelButton: true,
                confirmButtonText: 'Import Now',
                cancelButtonText: 'Cancel',
                confirmButtonColor: '#4f46e5',
                cancelButtonColor: '#6b7280',
            });

            if (result.isConfirmed) {
                await this.processImport(designs);
            }
        } catch (err: any) {
            Swal.close();
            Swal.fire({ icon: 'error', title: 'Error', text: 'Failed to read the Excel file. ' + (err?.message ?? '') });
        }
    }

    private parseExcelData(rawData: any[][]): { designs: Omit<Design, 'id'>[], errors: string[] } {
        const errors: string[] = [];
        const designMap = new Map<string, Omit<Design, 'id'>>();

        // Case-insensitive header matching so minor capitalisation differences don't block import
        const headerRow = rawData[0].map((h: any) => String(h).trim());
        const headerLower = headerRow.map(h => h.toLowerCase());
        const col = (name: string) => headerLower.indexOf(name.toLowerCase());

        const missingHeaders = REQUIRED_HEADERS.filter(h => col(h) === -1);
        if (missingHeaders.length > 0) {
            errors.push(`Missing required columns: ${missingHeaders.join(', ')}. Please use the sample template.`);
            return { designs: [], errors };
        }

        const iStyleNo = col('StyleNo'), iColor = col('Color'), iGroup = col('Group');
        const iSupplierName = col('SupplierName'), iSupplierCode = col('SupplierCode');
        const iSize = col('Size'), iMRP = col('MRP'), iWSP = col('WSP'), iCostPrice = col('CostPrice');
        const iBarcode = col('Barcode'), iSleeve = col('SleeveType'), iFabric = col('FabricDescription');

        for (let i = 1; i < rawData.length; i++) {
            const row = rawData[i];
            const rowNum = i + 1;

            // Skip rows where every cell is empty or whitespace
            if (row.every((cell: any) => String(cell ?? '').trim() === '')) continue;

            const styleNo = String(row[iStyleNo] ?? '').trim();
            const size = String(row[iSize] ?? '').trim();
            // Barcodes can be numeric in Excel; convert without precision loss for ≤15-digit numbers
            const barcode = String(row[iBarcode] ?? '').trim();
            const mrpRaw = row[iMRP];
            const wspRaw = row[iWSP];

            if (!styleNo) { errors.push(`Row ${rowNum}: StyleNo is required.`); continue; }
            if (!size)    { errors.push(`Row ${rowNum}: Size is required.`);    continue; }
            if (!barcode) { errors.push(`Row ${rowNum}: Barcode is required.`); continue; }

            const mrp = parseFloat(String(mrpRaw ?? ''));
            const wsp = parseFloat(String(wspRaw ?? ''));
            if (mrpRaw === '' || mrpRaw == null || isNaN(mrp)) { errors.push(`Row ${rowNum}: MRP must be a valid number.`); continue; }
            if (wspRaw === '' || wspRaw == null || isNaN(wsp)) { errors.push(`Row ${rowNum}: WSP must be a valid number.`); continue; }
            if (mrp < 0) { errors.push(`Row ${rowNum}: MRP cannot be negative.`); continue; }
            if (wsp < 0) { errors.push(`Row ${rowNum}: WSP cannot be negative.`); continue; }

            // CostPrice is optional — older import files won't have this column, and
            // a blank cell must NOT wipe a cost already stored on an existing size
            // (mergeSizes spreads the incoming size over the stored one), so a
            // blank/missing cost leaves the key out entirely.
            let costPrice: number | undefined = undefined;
            if (iCostPrice >= 0) {
                const costPriceRaw = row[iCostPrice];
                if (costPriceRaw !== '' && costPriceRaw != null) {
                    const parsedCostPrice = parseFloat(String(costPriceRaw));
                    if (isNaN(parsedCostPrice)) { errors.push(`Row ${rowNum}: CostPrice must be a valid number.`); continue; }
                    if (parsedCostPrice < 0) { errors.push(`Row ${rowNum}: CostPrice cannot be negative.`); continue; }
                    costPrice = parsedCostPrice;
                }
            }

            // Normalise SleeveType — accept any casing of Full / Half
            const sleeveRaw = iSleeve >= 0 ? String(row[iSleeve] ?? '').trim() : '';
            let sleeveType: string | null = null;
            if (sleeveRaw) {
                const lower = sleeveRaw.toLowerCase();
                if (lower === 'full')       sleeveType = 'Full';
                else if (lower === 'half')  sleeveType = 'Half';
                else {
                    errors.push(`Row ${rowNum}: SleeveType must be 'Full' or 'Half' (got '${sleeveRaw}').`);
                    continue;
                }
            }
            // null (not undefined) — Firestore rejects undefined field values

            const sizeObj: SizePrice = {
                size, price: mrp, WSP: wsp, ...(costPrice !== undefined ? { costPrice } : {}), BARCODE: barcode,
                sleeveType,
                fabricType: iFabric >= 0 ? String(row[iFabric] ?? '').trim() : '',
            };

            const color = iColor >= 0 ? String(row[iColor] ?? '').trim() : '';
            const group = iGroup >= 0 ? String(row[iGroup] ?? '').trim() : '';
            const supplierName = iSupplierName >= 0 ? String(row[iSupplierName] ?? '').trim() : '';
            const supplierCode = iSupplierCode >= 0 ? String(row[iSupplierCode] ?? '').trim() : '';
            // Group by StyleNo + Color (+ Group) so distinct colors of the same style
            // become separate design records instead of collapsing into one.
            const designKey = `${styleNo}|${color}|${group}`;

            if (designMap.has(designKey)) {
                designMap.get(designKey)!.sizes.push(sizeObj);
            } else {
                designMap.set(designKey, {
                    styleNo,
                    color,
                    group,
                    supplierName,
                    supplierCode,
                    sizes: [sizeObj],
                });
            }
        }

        return { designs: Array.from(designMap.values()), errors };
    }

    // Same normalisation used to group Excel rows into designs — case-insensitive
    // so "Red"/"red" or manually-entered vs. imported casing still match.
    private designKey(styleNo: string, color: string | undefined, group: string | undefined): string {
        return `${(styleNo ?? '').trim()}|${(color ?? '').trim()}|${(group ?? '').trim()}`.toLowerCase();
    }

    // Merge imported size rows into a design's existing sizes: a row matching an
    // existing size by (Size + SleeveType) updates that entry in place; anything
    // new is appended. Existing sizes not present in the import file are kept as-is.
    private mergeSizes(existingSizes: SizePrice[], importedSizes: SizePrice[]): SizePrice[] {
        const merged = existingSizes.map(s => ({ ...s }));
        for (const incoming of importedSizes) {
            const idx = merged.findIndex(s =>
                String(s.size).trim().toLowerCase() === String(incoming.size).trim().toLowerCase() &&
                (s.sleeveType ?? null) === (incoming.sleeveType ?? null)
            );
            if (idx >= 0) {
                merged[idx] = { ...merged[idx], ...incoming };
            } else {
                merged.push(incoming);
            }
        }
        return merged;
    }

    private async processImport(designs: Omit<Design, 'id'>[]) {
        Swal.fire({
            title: `Importing ${designs.length} design(s)…`,
            allowOutsideClick: false,
            didOpen: () => Swal.showLoading()
        });

        // Load current designs fresh (cached one-time read) so re-imports of the same
        // file — or imports of styles that already exist — update instead of duplicate.
        const existingDesigns = await new Promise<Design[]>((resolve, reject) => {
            this.designService.getDesigns().subscribe({ next: resolve, error: reject });
        });
        const existingByKey = new Map<string, Design>();
        for (const d of existingDesigns) {
            existingByKey.set(this.designKey(d.styleNo, d.color, d.group), d);
        }

        let createdCount = 0;
        let updatedCount = 0;
        const failedItems: { styleNo: string; reason: string }[] = [];

        for (const design of designs) {
            const key = this.designKey(design.styleNo, design.color, design.group);
            try {
                const existing = existingByKey.get(key);
                if (existing) {
                    const merged: Design = {
                        ...existing,
                        color: design.color,
                        group: design.group,
                        supplierName: design.supplierName || existing.supplierName,
                        supplierCode: design.supplierCode || existing.supplierCode,
                        sizes: this.mergeSizes(existing.sizes, design.sizes),
                    };
                    await this.designService.updateDesign(merged);
                    existingByKey.set(key, merged);
                    updatedCount++;
                } else {
                    await this.designService.createDesign(design);
                    createdCount++;
                }
            } catch (err: any) {
                failedItems.push({ styleNo: design.styleNo, reason: err?.message ?? 'Unknown error' });
            }
        }

        const summary = `${createdCount} created, ${updatedCount} updated`;
        if (failedItems.length === 0) {
            await Swal.fire({
                icon: 'success', title: 'Import Complete!',
                text: `${summary}.`,
                timer: 3000, showConfirmButton: false,
            });
        } else {
            const failRows = failedItems
                .map(f => `<li><strong>${f.styleNo}</strong>: ${f.reason}</li>`)
                .join('');
            await Swal.fire({
                icon: 'warning',
                title: 'Import Partially Complete',
                html: `<p>${summary}.</p>
                       <p class="mt-2 font-semibold text-red-600">${failedItems.length} failed:</p>
                       <ul class="list-disc pl-4 text-left text-sm max-h-40 overflow-y-auto mt-1">${failRows}</ul>`,
            });
        }
        this.loadDesigns();
    }

    // --- Bulk price update (existing designs, matched by Barcode) ---

    /**
     * Template pre-filled with every design size and its current prices, so
     * the user only fills/changes the CostPrice (or MRP / WSP) cells and
     * re-imports it with "Update Prices". Sizes missing a cost price come first.
     */
    async downloadPriceUpdateTemplate() {
        const designs = this.designs();
        if (designs.length === 0) {
            Swal.fire({ icon: 'info', title: 'No Data', text: 'There are no designs to update.' });
            return;
        }
        try {
            const XLSX = await import('xlsx');
            const lines: { missing: boolean; row: any[] }[] = [];
            for (const design of designs) {
                for (const size of design.sizes ?? []) {
                    lines.push({
                        missing: !this.hasCostPrice(size),
                        row: [
                            design.styleNo ?? '', design.color ?? '', size.size ?? '', size.sleeveType ?? '',
                            String(size.BARCODE ?? ''), size.price ?? '', size.WSP ?? '',
                            this.hasCostPrice(size) ? Number(size.costPrice) : '',
                        ],
                    });
                }
            }
            lines.sort((a, b) => Number(b.missing) - Number(a.missing)
                || String(a.row[0]).localeCompare(String(b.row[0]), undefined, { numeric: true })
                || String(a.row[1]).localeCompare(String(b.row[1]))
                || String(a.row[2]).localeCompare(String(b.row[2]), undefined, { numeric: true }));
            const ws = XLSX.utils.aoa_to_sheet([PRICE_UPDATE_HEADERS, ...lines.map(l => l.row)]);
            ws['!cols'] = [{ wch: 15 }, { wch: 12 }, { wch: 8 }, { wch: 10 }, { wch: 18 }, { wch: 10 }, { wch: 10 }, { wch: 10 }];
            const wb = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(wb, ws, 'Price Update');
            XLSX.writeFile(wb, `Design_Price_Update_${this.formatTimestamp(null, true)}.xlsx`);
        } catch (err) {
            console.error(err);
            Swal.fire({ icon: 'error', title: 'Download Failed', text: 'Could not generate the price update file.' });
        }
    }

    async onPriceUpdateFileSelected(event: Event) {
        const input = event.target as HTMLInputElement;
        if (!input.files?.length) return;
        const file = input.files[0];
        if (!file.name.match(/\.(xlsx|xls)$/i)) {
            Swal.fire({ icon: 'error', title: 'Invalid File', text: 'Please upload a valid Excel file (.xlsx or .xls).' });
            return;
        }

        Swal.fire({ title: 'Reading file…', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
        try {
            const XLSX = await import('xlsx');
            const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' });
            const rawData: any[][] = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
            Swal.close();

            const { updates, errors } = this.parsePriceUpdate(rawData);
            const errorList = (list: string[]) => `<ul class="list-disc pl-4 space-y-1 text-xs text-left max-h-40 overflow-y-auto mt-1">${list.map(e => `<li>${e}</li>`).join('')}</ul>`;
            if (updates.length === 0) {
                await Swal.fire({ icon: 'error', title: 'Nothing to Update', html: errors.length ? errorList(errors) : 'No rows with a price value were found.' });
                return;
            }

            const confirm = await Swal.fire({
                icon: 'info',
                title: 'Update Prices',
                html: `<p class="text-lg font-semibold text-green-700">${updates.length} barcode(s) with price values</p>
                       <p class="text-sm text-gray-500 mt-1">Only the CostPrice / MRP / WSP cells that are filled will be changed.</p>
                       ${errors.length ? `<div class="mt-3 border-t pt-3 text-yellow-700 text-sm font-semibold">${errors.length} row(s) skipped:</div>${errorList(errors)}` : ''}`,
                showCancelButton: true,
                confirmButtonText: 'Update Now',
                confirmButtonColor: '#4f46e5',
            });
            if (!confirm.isConfirmed) return;

            Swal.fire({ title: 'Updating prices…', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
            const result = await this.designService.updateSizePricesByBarcode(updates);
            const problems = [
                ...result.notFound.map(bc => `Barcode '${bc}' not found in Design Master.`),
                ...result.failed.map(f => `${f.styleNo}: ${f.reason}`),
            ];
            await Swal.fire({
                icon: problems.length ? 'warning' : 'success',
                title: problems.length ? 'Updated With Warnings' : 'Prices Updated',
                html: `<p>${result.sizesUpdated} size(s) updated across ${result.designsUpdated} design(s).</p>
                       ${problems.length ? errorList(problems) : ''}`,
            });
            this.loadDesigns();
        } catch (err: any) {
            Swal.close();
            Swal.fire({ icon: 'error', title: 'Error', text: 'Failed to update prices. ' + (err?.message ?? '') });
        }
    }

    private parsePriceUpdate(rawData: any[][]): { updates: Array<{ barcode: string; costPrice?: number; price?: number; WSP?: number }>; errors: string[] } {
        const errors: string[] = [];
        if (rawData.length < 2) return { updates: [], errors: ['The Excel file has no data rows.'] };
        const headerLower = rawData[0].map((h: any) => String(h).trim().toLowerCase());
        const col = (name: string) => headerLower.indexOf(name.toLowerCase());
        const iBarcode = col('Barcode'), iCost = col('CostPrice'), iMrp = col('MRP'), iWsp = col('WSP');
        if (iBarcode === -1) return { updates: [], errors: ['Missing required column: Barcode.'] };
        if (iCost === -1 && iMrp === -1 && iWsp === -1) return { updates: [], errors: ['Add at least one of the columns CostPrice, MRP or WSP.'] };

        const byBarcode = new Map<string, { barcode: string; costPrice?: number; price?: number; WSP?: number }>();
        for (let i = 1; i < rawData.length; i++) {
            const row = rawData[i];
            if (row.every((cell: any) => String(cell ?? '').trim() === '')) continue;
            const rowNum = i + 1;
            const barcode = String(row[iBarcode] ?? '').trim();
            if (!barcode) { errors.push(`Row ${rowNum}: Barcode is required.`); continue; }

            const read = (idx: number, label: string): number | undefined | null => {
                if (idx < 0) return undefined;
                const raw = row[idx];
                if (raw === '' || raw == null) return undefined;
                const n = parseFloat(String(raw));
                if (isNaN(n) || n < 0) { errors.push(`Row ${rowNum}: ${label} must be a number of 0 or more.`); return null; }
                return n;
            };
            const costPrice = read(iCost, 'CostPrice'), price = read(iMrp, 'MRP'), WSP = read(iWsp, 'WSP');
            if (costPrice === null || price === null || WSP === null) continue;
            if (costPrice === undefined && price === undefined && WSP === undefined) continue; // nothing to change on this row

            byBarcode.set(barcode, {
                barcode,
                ...(costPrice !== undefined ? { costPrice } : {}),
                ...(price !== undefined ? { price } : {}),
                ...(WSP !== undefined ? { WSP } : {}),
            });
        }
        return { updates: [...byBarcode.values()], errors };
    }

    // --- Pagination and Filter Methods ---
    onSearch(term: string) {
        this.searchTerm.set(term);
        this.currentPage.set(1);
    }

    changePage(page: number) {
        if (page >= 1 && page <= this.totalPages()) {
        this.currentPage.set(page);
        }
    }

    onItemsPerPageChange(event: Event) {
        const value = (event.target as HTMLSelectElement).value;
        this.itemsPerPage.set(Number(value));
        this.currentPage.set(1);
    }

}