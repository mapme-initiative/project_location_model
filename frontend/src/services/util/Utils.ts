import {ErrorObject, ValidateFunction} from "ajv";
import * as xlsx from "xlsx";
import {WorkBook} from "xlsx";
import {safeParseFloat} from "./FileConversionMethods.ts";
import * as ExcelJS from 'exceljs';

export enum OGMFileTypes {
    CSV = "text/csv",
    JSON_TEXT = "text/json",
    JSON_APP = "application/json",
    OPENOFFICE = "application/vnd.oasis.opendocument.spreadsheet",
    XLS = "application/vnd.ms-excel",
    XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    GEOJSON = "application/geo+json"
}

export type SupportedLangs = "en" | "fr" | "es" | "pt";

// ============================================================================
// Excel Conversion Functions
// ============================================================================
export default class Utils {
    static sheetNameMap = {
        en: "fill-me",
        fr: "fill-me Remplissez-moi",
        es: "fill-me - relléname",
        pt: "fill-me - preencha-me",
    };
    static sheetNameArray: Array<string> = ["fill-me", "fill-me Remplissez-moi", "fill-me - relléname", "fill-me - preencha-me"];

    private static readonly PROPERTY_ORDER_PREFIX = ['fid', 'scheme_version', 'date_of_data_collection'] as const;
    private static readonly PROPERTY_ORDER_SUFFIX = ['latitude', 'longitude'] as const;

    /** Internal marker for the original Excel sheet / CSV line number (not exported). */
    static readonly SOURCE_ROW_KEY = '__sourceRow';

    /** Placeholder BMZ project number used in the Excel template example row. */
    static readonly EXAMPLE_PROJECT_NO = 123456789;

    static isExampleProjectNo(value: unknown): boolean {
        return value === Utils.EXAMPLE_PROJECT_NO || value === String(Utils.EXAMPLE_PROJECT_NO);
    }

    /**
     * Removes template example rows (donor_project_no = 123456789).
     * Supports flat Excel rows and GeoJSON Features (properties.donor_project_no).
     * `keptIndexes` are 0-based positions in the input array (before removal).
     */
    static stripExampleRows<T extends Record<string, unknown>>(items: T[]): {
        items: T[];
        removedCount: number;
        keptIndexes: number[];
    } {
        const remaining: T[] = [];
        const keptIndexes: number[] = [];
        let removedCount = 0;

        items.forEach((item, index) => {
            const projectNo =
                item && typeof item === 'object' && 'properties' in item && item.properties
                    ? (item.properties as Record<string, unknown>).donor_project_no
                    : item?.donor_project_no;

            if (Utils.isExampleProjectNo(projectNo)) {
                removedCount++;
            } else {
                remaining.push(item);
                keptIndexes.push(index);
            }
        });

        return { items: remaining, removedCount, keptIndexes };
    }

    /**
     * Collect unique project numbers from feature properties for the email button.
     * `fieldName` comes from app config (`columns.for_email`); empty values are skipped.
     */
    static getProjectNumbers(
        features: Array<{ properties?: Record<string, unknown> | null }>,
        fieldName: string
    ): string[] {
        const numbers = new Set<string>();
        for (const feature of features) {
            const value = feature?.properties?.[fieldName];
            if (value === undefined || value === null) {
                continue;
            }
            const normalized = String(value).trim();
            if (normalized === '') {
                continue;
            }
            numbers.add(normalized);
        }
        return [...numbers];
    }

    private static hasCoordinateValue(value: unknown): boolean {
        return value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
    }

    /**
     * GeoJSON uploads can carry two sets of coordinates: the geometry and leftover
     * latitude/longitude properties (e.g. from an Excel sheet that was turned into
     * a GeoJSON in QGIS). The geometry always wins: latitude/longitude are removed
     * from the properties so they are neither validated nor exported.
     * `hasConflict` is true only when a non-empty latitude/longitude value was dropped
     * next to a geometry (empty leftovers are removed silently).
     */
    static resolveGeometryPriority<T extends { geometry?: unknown; properties?: Record<string, unknown> | null }>(
        feature: T
    ): { feature: T; hasConflict: boolean } {
        const props = feature?.properties;
        if (!props || typeof props !== 'object' || feature.geometry == null) {
            return { feature, hasConflict: false };
        }
        if (!('latitude' in props) && !('longitude' in props)) {
            return { feature, hasConflict: false };
        }
        const { latitude, longitude, ...rest } = props;
        return {
            feature: { ...feature, properties: rest },
            hasConflict: Utils.hasCoordinateValue(latitude) || Utils.hasCoordinateValue(longitude),
        };
    }

    /**
     * Applies resolveGeometryPriority to all features and returns a user-facing warning (if any).
     * `featureNumbers` are 1-based labels for the warning (original Feature indexes when provided).
     */
    static applyGeometryPriority<T extends { geometry?: unknown; properties?: Record<string, unknown> | null }>(
        features: T[],
        featureNumbers?: number[]
    ): { features: T[]; warnings: string[] } {
        const conflictRows: number[] = [];
        const resolved = features.map((feature, index) => {
            const result = Utils.resolveGeometryPriority(feature);
            if (result.hasConflict) {
                conflictRows.push(featureNumbers?.[index] ?? index + 1);
            }
            return result.feature;
        });
        if (conflictRows.length === 0) {
            return { features: resolved, warnings: [] };
        }
        const shown = conflictRows.slice(0, 10).join(', ');
        const rows = conflictRows.length > 10 ? `${shown}, … (${conflictRows.length} in total)` : shown;
        return {
            features: resolved,
            warnings: [
                `Warning: Two sets of coordinates were found (geometry and latitude/longitude properties) in feature(s) ${rows}. ` +
                `The geometry from the GeoJSON is used for validation; the latitude/longitude values are ignored and removed from the validated output.`,
            ],
        };
    }

    static getExampleRowsRemovedNote(removedCount: number): string | null {
        if (removedCount <= 0) {
            return null;
        }
        return 'Note: Example row(s) with project number 123456789 were removed from the validated output.';
    }

    /** PLM calendar-date fields that ODP may export with a trailing timestamp. */
    private static readonly ODP_DATE_FIELDS = [
        'date_of_data_collection',
        'activity_start_date',
        'activity_end_date',
    ] as const;

    /**
     * ISO-8601 date-time with an explicit timezone (Z or ±HH:MM).
     * Time-of-day and offset ranges are checked so malformed values are left unchanged.
     * Offsets are limited to ±00:00–±13:59, plus exactly ±14:00.
     */
    private static readonly ODP_TIMESTAMP_PATTERN =
        /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d+)?(Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/;

    /**
     * If `value` is an ISO timestamp with an explicit timezone, return its
     * `YYYY-MM-DD` prefix as written (no timezone conversion). Otherwise return
     * the value unchanged so schema validation can reject it.
     */
    static normalizeOdpDateValue(value: unknown): unknown {
        if (typeof value !== 'string') {
            return value;
        }
        const match = Utils.ODP_TIMESTAMP_PATTERN.exec(value);
        return match ? match[1] : value;
    }

    /**
     * Strip ODP timestamps from the three PLM date fields on GeoJSON Features
     * (or flat rows). Ordinary `YYYY-MM-DD` values and non-matching strings are
     * left untouched.
     */
    static normalizeOdpDates<T extends Record<string, unknown>>(rows: T[]): T[] {
        return rows.map((row) => {
            if (row && typeof row === 'object' && 'properties' in row && row.properties) {
                const props = row.properties as Record<string, unknown>;
                let changed = false;
                const nextProps: Record<string, unknown> = { ...props };
                for (const field of Utils.ODP_DATE_FIELDS) {
                    if (!(field in nextProps)) {
                        continue;
                    }
                    const normalized = Utils.normalizeOdpDateValue(nextProps[field]);
                    if (normalized !== nextProps[field]) {
                        nextProps[field] = normalized;
                        changed = true;
                    }
                }
                return changed ? { ...row, properties: nextProps } : row;
            }

            let changed = false;
            const nextRow: Record<string, unknown> = { ...row };
            for (const field of Utils.ODP_DATE_FIELDS) {
                if (!(field in nextRow)) {
                    continue;
                }
                const normalized = Utils.normalizeOdpDateValue(nextRow[field]);
                if (normalized !== nextRow[field]) {
                    nextRow[field] = normalized;
                    changed = true;
                }
            }
            return changed ? (nextRow as T) : row;
        });
    }

    /**
     * Builds properties in a stable export order: fid, scheme_version,
     * date_of_data_collection, then remaining fields in source insertion order,
     * then latitude and longitude. Only reorders existing keys (AJV supplies defaults).
     */
    static buildOrderedProperties(raw: Record<string, unknown>): Record<string, unknown> {
        const ordered: Record<string, unknown> = {};
        const reserved = new Set<string>([...Utils.PROPERTY_ORDER_PREFIX, ...Utils.PROPERTY_ORDER_SUFFIX]);

        for (const key of Utils.PROPERTY_ORDER_PREFIX) {
            if (key in raw && raw[key] !== undefined) {
                ordered[key] = raw[key];
            }
        }

        for (const key of Object.keys(raw)) {
            if (!reserved.has(key)) {
                ordered[key] = raw[key];
            }
        }

        for (const key of Utils.PROPERTY_ORDER_SUFFIX) {
            if (key in raw && raw[key] !== undefined) {
                ordered[key] = raw[key];
            }
        }

        return ordered;
    }

    static orderFeature<T extends { properties?: Record<string, unknown> }>(feature: T): T {
        let withoutMeta = feature;
        if (feature && typeof feature === 'object' && Utils.SOURCE_ROW_KEY in feature) {
            withoutMeta = { ...feature };
            delete (withoutMeta as Record<string, unknown>)[Utils.SOURCE_ROW_KEY];
        }
        if (!withoutMeta.properties) {
            return withoutMeta;
        }
        return { ...withoutMeta, properties: Utils.buildOrderedProperties(withoutMeta.properties) };
    }

    static orderFeatureCollection<T extends { type?: string; features?: Array<{ properties?: Record<string, unknown> }> }>(
        collection: T
    ): T {
        if (!collection?.features) {
            return collection;
        }
        return {
            ...collection,
            features: collection.features.map((feature) => Utils.orderFeature(feature)),
        };
    }

    /* eslint-disable @typescript-eslint/no-explicit-any */
    static isExcelObjectWithProperties(obj: any): boolean {
        const keys = Object.keys(obj).filter((key) => key !== Utils.SOURCE_ROW_KEY);
        return keys.length > 1;
    }

    /** Original Excel sheet row or CSV line number attached during parsing (if any). */
    static getSourceRow(item: unknown): number | undefined {
        if (!item || typeof item !== 'object') {
            return undefined;
        }
        const value = (item as Record<string, unknown>)[Utils.SOURCE_ROW_KEY];
        return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    }
    static getDataBySheetNameByXSLX(workbook: WorkBook, sheetName: string) {
        const data = xlsx.utils
            .sheet_to_json(workbook.Sheets[sheetName], {range: 2, raw: false, UTC: true, dateNF:"yyyy-mm-dd"})
            .filter(this.isExcelObjectWithProperties);
        return data;
    }


    /* eslint-disable @typescript-eslint/no-explicit-any */
    static toGeoFeature(row: any) {
        const {
            latitude,
            longitude,
            [Utils.SOURCE_ROW_KEY]: sourceRow,
            ...rest
        } = row;

        const feature: {
            type: string;
            geometry: { type: string; coordinates: number[] };
            properties: Record<string, unknown>;
            [key: string]: unknown;
        } = {
            type: "Feature",
            geometry: {
                type: "Point",
                coordinates: [safeParseFloat(longitude), safeParseFloat(latitude)]
            },
            properties: Utils.buildOrderedProperties({
                ...rest,
                latitude: safeParseFloat(latitude),
                longitude: safeParseFloat(longitude),
            }),
        };
        if (typeof sourceRow === 'number' && Number.isFinite(sourceRow)) {
            feature[Utils.SOURCE_ROW_KEY] = sourceRow;
        }
        return feature;
    }


    public static excelToJson(data: string | ArrayBuffer | null | undefined, lang: SupportedLangs) {
        const {wb, expectedSheetName} = this.useXlsxLbToConvert(data, lang);
        return this.getDataBySheetNameByXSLX(wb, expectedSheetName);
    }


    public static excelToGeoJson(data: string | ArrayBuffer | null | undefined, lang: SupportedLangs) {
        const {wb, expectedSheetName} = this.useXlsxLbToConvert(data, lang);
        return this.getDataBySheetNameByXSLX(wb, expectedSheetName).map(this.toGeoFeature);
    }
    public static excelJSToJSON(data: string | ArrayBuffer | null | undefined, lang: SupportedLangs) {
        return  this.useExcelJsTo(data, lang);
    }
    private static async useExcelJsTo(data: string | ArrayBuffer | null | undefined, lang: SupportedLangs) {
        // Konvertiere die Daten mit ExcelJS in ein JavaScript-Array
        // WICHTIG: Überspringe Data Validations für bessere Performance
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(data as ArrayBuffer, {
            // Überspringe Features, die wir nicht brauchen
            ignoreNodes: [
                'dataValidations',
                'headerFooter',
                'pageSetup',
                'pageMargins',
                // NEU: alle weiteren unnötigen Nodes
                'conditionalFormattings', // oft sehr groß in Formular-Sheets
                'drawing',                // Charts, Bilder
                'hyperlinks',
                'tableParts',
                'autoFilter',
                'mergeCells',
                'sheetProtection',
                'legacyDrawing',
                'extLst',                 // Erweiterungen
                'rowBreaks',
                'colBreaks',
                'picture',
            ]
        });
        const isLangSupported = this.sheetNameArray.includes(this.sheetNameMap[lang]);


        if (!wb) {
            throw new Error('Workbook is null or undefined');
        }
        if (!isLangSupported) {
            throw new Error("The selected Excel file does not contain a valid sheet. Please ensure the sheet is named either 'fill-me' or 'fill-me Remplissez-moi'.");
        }

        if (!(lang in this.sheetNameMap)) {
            throw new Error(`Unsupported language: ${lang}. Supported languages are: ${Object.keys(this.sheetNameMap).join(', ')}`);
        }

        const expectedSheetName = this.sheetNameMap[lang];

        if (!wb.worksheets.some(sheet => sheet.name === this.sheetNameMap[lang])) {
            throw new Error(
                `Sheet "${expectedSheetName}" not found for language ${lang}. ` +
                `Available sheets are: ${wb.worksheets.map(sheet => sheet.name).join(', ')}`
            );
        }

        return this.getDataBySheetNameByExcelJS(wb, expectedSheetName).filter(this.isExcelObjectWithProperties);


    }
    private static getDataBySheetNameByExcelJS(workbook: ExcelJS.Workbook, sheetName: string) {
        // Hole NUR das "fill-me" Sheet
        const worksheet = workbook.getWorksheet(sheetName);

        if (!worksheet) {
            throw new Error("Error: 'fill-me' worksheet not found in the Excel file.");
        }

        // Einmaliger Bulk-Zugriff: komplettes Sheet als 2D-Array (1-basiert, sparse)
        const allValues = worksheet.getSheetValues() as any[][];

        // Header aus Zeile 3 lesen
        const headerRow = allValues[3];
        if (!headerRow || headerRow.length === 0) return [];

        // Header-Map aufbauen: colIndex → headerName
        const headers: string[] = [];
        for (let i = 1; i < headerRow.length; i++) {
            if (headerRow[i] != null) {
                headers[i] = headerRow[i].toString();
            }
        }

        const jsonData: any[] = [];
        const rowCount = worksheet.rowCount;

        for (let rowIndex = 5; rowIndex <= rowCount; rowIndex++) {
            const row = allValues[rowIndex];
            if (!row) continue; // leere Zeile (sparse array)

            const rowData: any = {};
            let hasData = false;

            for (let colIndex = 1; colIndex < row.length; colIndex++) {
                const header = headers[colIndex];
                if (!header) continue;

                const cellValue = row[colIndex];
                if (cellValue == null) continue;

                // Dates als YYYY-MM-DD Strings ausgeben (kompatibel mit format: "date" im Schema)
                if (cellValue instanceof Date) {
                    rowData[header] = cellValue.toISOString().split('T')[0];
                } else if (typeof cellValue === 'object' && 'richText' in cellValue) {
                    rowData[header] = cellValue.richText.map((t: any) => t.text).join('');
                } else if (typeof cellValue === 'object' && 'result' in cellValue) {
                    rowData[header] = cellValue.result;
                } else {
                    rowData[header] = cellValue;
                }

                hasData = true;
            }

            if (hasData) {
                rowData[Utils.SOURCE_ROW_KEY] = rowIndex;
                jsonData.push(rowData);
            }
        }

        return jsonData;
    }


    private static useXlsxLbToConvert(data: string | ArrayBuffer, lang: SupportedLangs) {


        const wb = xlsx.read(
            // Support both Buffer (Node.js / testing) and binary string (browser)
            typeof data === 'string' ? data as string : data,
            {type: typeof data === 'string' ? "binary" : "buffer"}
        );
        const isLanguageSupported = this.sheetNameArray.includes(this.sheetNameMap[lang]);


        if (!wb) {
            throw new Error('Workbook is null or undefined');
        }
        if (!isLanguageSupported) {
            throw new Error("The selected Excel file does not contain a valid sheet. Please ensure the sheet is named either 'fill-me' or 'fill-me Remplissez-moi'.");
        }

        if (!(lang in this.sheetNameMap)) {
            throw new Error(`Unsupported language: ${lang}. Supported languages are: ${Object.keys(this.sheetNameMap).join(', ')}`);
        }

        const expectedSheetName = this.sheetNameMap[lang];

        if (!wb.SheetNames.includes(expectedSheetName)) {
            throw new Error(
                `Sheet "${expectedSheetName}" not found for language ${lang}. ` +
                `Available sheets are: ${wb.SheetNames.join(', ')}`
            );
        }
        return {wb, expectedSheetName};
    }



// ============================================================================
// Validation Utility Functions
// ============================================================================
    public static toDateObj(key, value){
        if (typeof value !== 'string') return value;
        // ISO-Datetime: "2019-12-13T00:00:00", "2019-12-13T00:00:00.000Z", "2019-12-13T00:00:00+01:00"
        const isoDateTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;
        // Nur Datum: "2019-12-13"
        const isoDateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/;
        if (isoDateTimePattern.test(value) || isoDateOnlyPattern.test(value)) {
            const date = new Date(value);
            if (!isNaN(date.getTime())) {
                return date;
            }
        }
        return value;
    }
    public static formatError(error: ErrorObject): string {
        const path = error.instancePath ? ` at "${error.instancePath}"` : "";
        const message = error.message ? `: ${error.message}` : "";
        return `Error${path}${message}`;
    }

    public static toValidatedFeature(
        feature: any,
        validateProject: ValidateFunction<unknown>,
        itemNumber = 1,
        itemLabel: 'Row' | 'Feature' = 'Feature'
    ): any | null {
        const isValid = validateProject(feature);

        if(isValid == false && validateProject.errors == null)
            console.error("Validation failed but no errors provided by AJV");
        if(isValid == false && validateProject.errors != null) {
            const formatted = Utils.formatAjvErrorsWithRow(validateProject.errors, itemNumber, itemLabel);
            console.log(formatted.join("\n"));
            throw new Error(formatted.join("\n"));
        }
        return isValid ? feature : null;
    }

    public static notNull<T>(value: T | null): value is T {
        return value !== null;
    }

    public static notUndefined<T>(value: T | undefined): value is T {
        return value !== undefined;
    }

    /**
     * Extract the field name from an AJV error, handling both core and project validator paths.
     * Core validator paths: "/field_name" or "" (root, for required errors)
     * Project validator paths: "/properties/field_name"
     */
    static extractFieldName(error: ErrorObject): string {
        // For "required" errors, the field name is in params.missingProperty
        if (error.keyword === "required" && error.params?.missingProperty) {
            return error.params.missingProperty;
        }

        // Extract from instancePath: "/properties/field_name" or "/field_name"
        const path = error.instancePath || "";
        const parts = path.split("/").filter(Boolean);

        // Skip "properties" prefix if present
        if (parts[0] === "properties" && parts.length > 1) {
            return parts[1];
        }
        return parts[parts.length - 1] || "";
    }

    /**
     * Format a single AJV error into a human-readable message.
     * `itemLabel` is "Row" for Excel/CSV and "Feature" for GeoJSON.
     */
    static formatSingleError(
        error: ErrorObject,
        itemNumber: number,
        itemLabel: 'Row' | 'Feature' = 'Row'
    ): string {
        const fieldName = Utils.extractFieldName(error);
        const prefix = `${itemLabel} ${itemNumber}`;

        switch (error.keyword) {
            case "required": {
                return `${prefix}: Missing value for "${fieldName}".`;
            }
            case "type": {
                const expectedType = error.params?.type || "unknown";
                return `${prefix}: "${fieldName}" must be of type ${expectedType}.`;
            }
            case "enum": {
                const allowed = error.params?.allowedValues;
                if (allowed && allowed.length <= 8) {
                    return `${prefix}: "${fieldName}" has an invalid value. Allowed values: ${allowed.join(", ")}.`;
                }
                return `${prefix}: "${fieldName}" has an invalid value. Please check the documentation for allowed values.`;
            }
            case "instanceof": {
                if (error.params?.instanceof === "Date") {
                    return `${prefix}: "${fieldName}" must be a valid date (e.g. 2022-01-01).`;
                }
                return `${prefix}: "${fieldName}" has an invalid format.`;
            }
            case "format": {
                return `${prefix}: "${fieldName}" has an invalid format (expected: ${error.params?.format || "unknown"}).`;
            }
            case "oneOf":
            case "anyOf": {
                if (!fieldName) {
                    return `${prefix}: Data does not match the expected schema.`;
                }
                return `${prefix}: "${fieldName}" does not match any of the expected formats.`;
            }
            default: {
                // Fallback: use AJV's message but with cleaner formatting
                const msg = error.message || "unknown validation error";
                if (fieldName) {
                    return `${prefix}: "${fieldName}" — ${msg}.`;
                }
                return `${prefix}: ${msg}.`;
            }
        }
    }

    /**
     * Check if an AJV error is coordinate/geometry-related.
     */
    static isCoordinateError(error: ErrorObject): boolean {
        return !!(error.instancePath && (
            error.instancePath.startsWith("/geometry/coordinates") ||
            error.instancePath === "/geometry/type" ||
            (error.instancePath === "/geometry" &&
                (error.message?.includes("required property") ||
                    error.message?.includes("must match exactly one schema") ||
                    error.message?.includes("must be null")))
        ));
    }

    public static sanitizeLang(lang: string): SupportedLangs {
        switch (lang) {
            case 'fr':
                return 'fr';
            case 'es':
                return 'es';
            case 'pt':
                return 'pt';
            case 'en':
                return 'en';
            default:
                console.warn(`Unsupported language "${lang}", falling back to "en"`);
                return 'en';
        }
    }

    /**
     * Format AJV errors with Row/Feature numbers.
     * Produces human-readable messages grouped by error type.
     */
    public static formatAjvErrorsWithRow(
        errors: ErrorObject[],
        itemNumber: number,
        itemLabel: 'Row' | 'Feature' = 'Row'
    ): string[] {
        if (!errors) {
            return [];
        }

        const hasCoordinateErrors = errors.some(Utils.isCoordinateError);
        const resultErrors: string[] = [];

        if (hasCoordinateErrors) {
            resultErrors.push(`${itemLabel} ${itemNumber}: Invalid or missing coordinates (latitude/longitude). The location will not appear on the map.`);
        }

        errors.forEach(error => {
            if (Utils.isCoordinateError(error)) {
                return;
            }
            resultErrors.push(Utils.formatSingleError(error, itemNumber, itemLabel));
        });

        return resultErrors;
    }
}
