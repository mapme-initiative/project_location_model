import Papa from "papaparse";

export const safeParseFloat = (unsafeFloatString: string): number => {
    try {
        return parseFloat(unsafeFloatString)
    } catch {
        return NaN
    }
};


// Transform CSV/Excel data to use location with nested latitude and longitude
/* eslint-disable  @typescript-eslint/no-explicit-any */
export const transformCsvToLocation = (data: string | ArrayBuffer | null | undefined) => {
    if (data == null) return [];
    const parsedData:Array<any> = Papa.parse(data as string, { header: true, dynamicTyping: true }).data;

    return parsedData.map((row, index) => {
        const { latitude, longitude, ...rest } = row;

        return {
            type: "Feature",
            // CSV line number including the header line (header = 1, first data row = 2).
            __sourceRow: index + 2,
            geometry: {
                type: "Point",
                coordinates: [safeParseFloat(longitude), safeParseFloat(latitude)]
            },
            properties: {
                ...rest
            }
        };
    });
};
