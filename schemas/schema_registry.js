import {
    MovieSchema,
    TVShowSchema,
    MusicSchema,
    PodcastSchema,
    VideoGameSchema,
    BookSchema,
    AnimeSchema,
    PersonSchema,
    PlaceSchema,
    CountrySchema,
    OrganizationSchema,
    ProductSchema,
    RecipeSchema,
    RestaurantSchema,
    NewsArticleSchema,
    CourseSchema,
    AcademicPaperSchema,
    MedicalConditionSchema,
    DrugSchema,
    SportEventSchema,
    AthleteSchema,
    EventSchema,
    AnimalSchema,
    PlantSchema,
    ChemicalElementSchema,
    SoftwareSchema,
    HardwareSchema,
    VehicleSchema,
    RealEstateSchema,
    JobListingSchema,
    StockSchema,
    CryptocurrencySchema,
    HotelSchema,
    FlightSchema,
    TouristAttractionSchema,
    FashionItemSchema,
    ArtworkSchema,
    LegalDocumentSchema,
    GovernmentEntitySchema,
    WeatherSchema,
    SocialMediaProfileSchema,
    SocialMediaPostSchema,
    GoogleSchema,
} from './category_schemas.js';

/**
 * Schema Registry — maps category keys to their Mongoose schemas and metadata.
 * Used by AIService to classify crawled page content into entity categories
 * and extract schema-specific field values.
 */
const schemaRegistry = {
    movie:               { schema: MovieSchema,              description: 'Films, movies, cinema' },
    tv_show:             { schema: TVShowSchema,             description: 'TV series, television shows, seasons, episodes' },
    music:               { schema: MusicSchema,              description: 'Songs, music tracks, albums, artists' },
    podcast:             { schema: PodcastSchema,            description: 'Podcasts, audio shows, episodes' },
    video_game:          { schema: VideoGameSchema,          description: 'Video games, PC/console/mobile games' },
    book:                { schema: BookSchema,               description: 'Books, novels, publications, literature' },
    anime:               { schema: AnimeSchema,              description: 'Anime, Japanese animation and manga' },
    person:              { schema: PersonSchema,             description: 'People, celebrities, public figures, biographies' },
    place:               { schema: PlaceSchema,              description: 'Places, locations, businesses, landmarks' },
    country:             { schema: CountrySchema,            description: 'Countries, nations, territories' },
    organization:        { schema: OrganizationSchema,       description: 'Companies, organizations, corporations, NGOs' },
    product:             { schema: ProductSchema,            description: 'Consumer products, goods, merchandise' },
    recipe:              { schema: RecipeSchema,             description: 'Recipes, cooking instructions, food preparation' },
    restaurant:          { schema: RestaurantSchema,         description: 'Restaurants, eateries, food establishments' },
    news_article:        { schema: NewsArticleSchema,        description: 'News articles, journalism, press coverage' },
    course:              { schema: CourseSchema,             description: 'Online courses, educational programs, tutorials' },
    academic_paper:      { schema: AcademicPaperSchema,      description: 'Academic papers, research, scientific publications' },
    medical_condition:   { schema: MedicalConditionSchema,   description: 'Medical conditions, diseases, health issues' },
    drug:                { schema: DrugSchema,               description: 'Medications, pharmaceuticals, drugs' },
    sport_event:         { schema: SportEventSchema,         description: 'Sports events, matches, games, competitions' },
    athlete:             { schema: AthleteSchema,            description: 'Athletes, sports players, sportspeople' },
    event:               { schema: EventSchema,              description: 'Events, concerts, festivals, conferences' },
    animal:              { schema: AnimalSchema,             description: 'Animals, wildlife, species' },
    plant:               { schema: PlantSchema,              description: 'Plants, flowers, trees, vegetation' },
    chemical_element:    { schema: ChemicalElementSchema,    description: 'Chemical elements, periodic table entries' },
    software:            { schema: SoftwareSchema,           description: 'Software applications, programs, apps' },
    hardware:            { schema: HardwareSchema,           description: 'Hardware devices, electronics, gadgets' },
    vehicle:             { schema: VehicleSchema,            description: 'Vehicles, cars, motorcycles, trucks' },
    real_estate:         { schema: RealEstateSchema,         description: 'Real estate, properties, homes, apartments' },
    job_listing:         { schema: JobListingSchema,         description: 'Job listings, employment, career opportunities' },
    stock:               { schema: StockSchema,              description: 'Stocks, equities, market securities' },
    cryptocurrency:      { schema: CryptocurrencySchema,     description: 'Cryptocurrencies, digital currencies, tokens' },
    hotel:               { schema: HotelSchema,              description: 'Hotels, lodging, accommodations' },
    flight:              { schema: FlightSchema,             description: 'Flights, air travel, airline routes' },
    tourist_attraction:  { schema: TouristAttractionSchema,  description: 'Tourist attractions, sightseeing, landmarks' },
    fashion_item:        { schema: FashionItemSchema,        description: 'Fashion, clothing, apparel, accessories' },
    artwork:             { schema: ArtworkSchema,            description: 'Art, paintings, sculptures, creative works' },
    legal_document:      { schema: LegalDocumentSchema,      description: 'Legal documents, court cases, laws, regulations' },
    government_entity:   { schema: GovernmentEntitySchema,   description: 'Government entities, agencies, departments' },
    weather:             { schema: WeatherSchema,            description: 'Weather data, forecasts, climate information' },
    social_media_profile:{ schema: SocialMediaProfileSchema, description: 'Social media profiles, user accounts' },
    social_media_post:   { schema: SocialMediaPostSchema,    description: 'Social media posts, tweets, updates' },
    google:              { schema: GoogleSchema,             description: 'General web page, search result (fallback when no specific category fits)' },
};

/**
 * Extract field names and types from a Mongoose schema for AI prompting.
 * Handles nested/dot-notation paths (e.g. social_media.twitter).
 *
 * @param {import('mongoose').Schema} schema - A Mongoose schema instance.
 * @returns {Object} Map of field name → type string (or nested object).
 */
export function getSchemaFields(schema) {
    const fields = {};

    for (const [key, pathObj] of Object.entries(schema.paths)) {
        if (key === '_id' || key === '__v') continue;

        // Dot-notation indicates a nested sub-document field
        if (key.includes('.')) {
            const parts = key.split('.');
            let current = fields;
            for (let i = 0; i < parts.length - 1; i++) {
                if (typeof current[parts[i]] !== 'object' || current[parts[i]] === null) {
                    current[parts[i]] = {};
                }
                current = current[parts[i]];
            }
            current[parts[parts.length - 1]] = pathObj.instance || 'Mixed';
        } else {
            fields[key] = pathObj.instance || 'Mixed';
        }
    }

    return fields;
}

/**
 * Get a compact category → description map for the classification prompt.
 * @returns {Object<string, string>}
 */
export function getCategoryList() {
    const list = {};
    for (const [key, entry] of Object.entries(schemaRegistry)) {
        list[key] = entry.description;
    }
    return list;
}

/**
 * Get the field definitions for a specific category.
 * @param {string} categoryKey - The category key from the registry.
 * @returns {Object|null} Field definition map, or null if category not found.
 */
export function getCategoryFields(categoryKey) {
    const entry = schemaRegistry[categoryKey];
    if (!entry) return null;
    return getSchemaFields(entry.schema);
}

/**
 * Get all valid category keys.
 * @returns {string[]}
 */
export function getCategoryKeys() {
    return Object.keys(schemaRegistry);
}

export default schemaRegistry;
