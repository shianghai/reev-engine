import { Schema } from 'mongoose';

export const LegalDocumentSchema = new Schema({
    title: String,
    description: String,
    document_type: String,
    jurisdiction: String,
    court: String,
    case_number: String,
    date_filed: String,
    date_decided: String,
    parties: [String],
    judges: [String],
    status: String,
    summary: String,
    url: String,
    pdf_url: String,
    citation: String,
    practice_area: String,
    keywords: [String],
});
