import { Schema } from 'mongoose';

export const GoogleSchema = new Schema({
    title: String,
    description: String,
    url: String,
    display_url: String,
    thumbnail_url: String,
    image_url: String,
    video_url: String,
    has_video: Boolean,
    // AI-enriched fields (populated by page crawler + AI analysis)
    ai_summary: String,
    ai_category: {
        type: String,
        enum: [
            'article', 'product', 'video', 'social_media', 'news', 'blog',
            'documentation', 'forum', 'wiki', 'academic', 'recipe', 'event',
            'directory', 'other',
        ],
    },
    ai_keywords: [String],
    ai_sentiment: {
        type: String,
        enum: ['positive', 'negative', 'neutral', 'mixed'],
    },
    ai_relevance_score: Number,
    ai_content_quality: {
        type: String,
        enum: ['high', 'medium', 'low'],
    },
    ai_language: String,
    ai_entities: [String],
    ai_topics: [String],
});
