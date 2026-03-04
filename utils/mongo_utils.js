import mongoose from "mongoose";
import { GetSchemaData } from "./schema_utils.js";

/**
 * Saves an object to the to the mongodb database
 * @param {Object} data the response recieved in the response listener. contains the results array and page number 
 * @param {ReevItemSchema} schema the schema used for the saving of the results to the database 
 * @param {Object} _idProps the fields which will be used to construct the id of each database item
 * @param {Object} dbItemProps the additional properties that are added to the database item
 * @param {Class} cacheInstance an instance of PhraseCache class. Used for saving and getting a cache from the database
 */
async function saveResponse(data, schema, connection,  _idProps, dbItemProps, cacheInstance, schemaMapper){

    if(Array.isArray(data.results)){
      let current_page = data.currentPage
      let total_pages = data.totalPages
      let model;
      for(const value of data.results){
        if(mongoose.models.reevitem){
          model = mongoose.model('reevitems')
        }
        else {
          model = mongoose.model('reevitems', schema);
        }

        // ── AI-classified data takes priority over static schemaMapper ──
        let schemaData;
        let itemCategory = dbItemProps.category;
        const apiTrustScore = dbItemProps.trustScore || { source: 5.0, aiEnriched: 8.0, tier: 'unknown' };
        let finalTrustScore = apiTrustScore.source;
        let finalTrustTier = apiTrustScore.tier;

        if (value._extractedData) {
          // The AI classified this result into a specific entity category
          // and extracted schema-specific fields from the crawled page.
          schemaData = value._extractedData;
          itemCategory = value._classifiedCategory || itemCategory;

          // Merge lightweight AI context into the schema data so it's
          // persisted alongside the entity fields.
          if (value._aiContext) {
            schemaData._aiContext = value._aiContext;

            // Factor in AI relevance score to adjust trust
            const relevance = value._aiContext.ai_relevance_score;
            const quality = value._aiContext.ai_content_quality;

            // Weighted blend: 40% source trust + 60% AI trust
            finalTrustScore = parseFloat(
              ((apiTrustScore.source * 0.4) + (apiTrustScore.aiEnriched * 0.6)).toFixed(1)
            );

            // Apply modifiers based on AI confidence signals
            if (typeof relevance === 'number') {
              // Low-relevance pages get a penalty (up to -1.5)
              finalTrustScore += (relevance - 0.5) * 3; // range: -1.5 to +1.5
            }
            if (quality === 'low')  finalTrustScore -= 0.5;
            if (quality === 'high') finalTrustScore += 0.5;

            // Clamp to 0-10
            finalTrustScore = parseFloat(Math.max(0, Math.min(10, finalTrustScore)).toFixed(1));
            finalTrustTier = 'ai_enriched';
          }
        } else {
          // Fallback: use the static schemaMapper (non-AI path, or AI failed)
          schemaData = GetSchemaData(value, schemaMapper);
        }

        const id = constructId({...value, ...dbItemProps}, _idProps);

        // Strip the trustScore object from dbItemProps before spreading
        // (we save it as a flat number + tier string instead)
        const { trustScore: _ts, ...cleanDbProps } = dbItemProps;

        const newReevItem = new model({
            id,
          ...cleanDbProps,
          category: itemCategory,
          trustScore: finalTrustScore,
          trustTier: finalTrustTier,
          itemInfo: {...schemaData}
        }); 
          
        try{           
                const savedReevItem = await newReevItem.save();           
                //console.log("savedReevItem: ", savedReevItem.searchPhrase);           
                const cache = await cacheInstance.getCache(savedReevItem.sourceEndpoint);
                cache.cachedPhrases.set(savedReevItem.searchPhrase, {
                    lastPageQueried: data.currentPage,
                    lastQueryDate: Date.now(),
                    totalPages: data.totalPages
                });
                
                await cacheInstance.saveCache(cache);              
        }
        catch(err){
          if(err.code === 11000 ){
            //handle duplicate key error
            //filter out the duplicated item and call the saveResponse function again with the filtered data
            const newData = data.results.filter((result)=>{
              return result.id != newReevItem.itemInfo.id;
            });
            const tempData = {...data, results: newData}
            if(newData.length){
              await saveResponse(tempData, schema, connection, _idProps, dbItemProps, cacheInstance)
            }
          }
          else{
            console.log("errorrrr: ", err)
            throw err;
          }
        
        }
      }

      return {current_page, total_pages}
    }   
    
  }


/** 
 * 
 * @param {} cacheInstance an instance of PhraseCache class initialised with the searchPhrase and the endpointName. Used for saving and getting a cache in the database
 * @param {String} endPointName the name of the endpoint to use for the cache fething
 * @returns {Object} retrieved cache from the database or a newly saved one if there was no previous one
 */
 export async function getPhraseCache(cacheInstance, endPointName, apiName, searchPhrase){
    let resultCache = null;
    
    try{
      const cache = await cacheInstance.getCache(endPointName);     
        if(cache != null){
          let tempCache = cache;
          const cachedPhrase = cache?.cachedPhrases.get(searchPhrase);
          if(cachedPhrase !== undefined){
            //check if phrase already exists in the cached endpoints
            resultCache = cache;         
          }
          else {
              tempCache.cachedPhrases.set(searchPhrase, {
                lastPageQueried: 0,
                totalPages: 1,
                lastQueryDate: Date.now(),
              });
          
              //update existing cache with the endpoint details
              const savedCache = await cacheInstance.saveCache(tempCache);
              resultCache = savedCache
          }
                
        }
        else {
          //create a new cache
            const newCache =  {
              endPointId: endPointName,
              apiName: apiName,
              cachedPhrases: new Map([
                  [searchPhrase, {                      
                      totalPages: 0,
                      lastPageQueried: 0,
                      lastQueryDate: new Date()
                  }]
              ])
            };
            
            const cache = await cacheInstance.saveCache(newCache);
            
            resultCache = cache;         
        }
    }
    catch(error){
      throw error;
    }
    return resultCache;
     
  }

  /**
   * Construct a stringified object from @param data based on @param _idProps which will be used as a unique id in saving to the database
   * @param {Object} data a response object gotten from an enpoint query
   * @param {Object} _idProps contains the keys that would be used to get the required get the required fields to construct the id
   * @returns 
   */
  export function constructId(data, _idProps){
    const _id = {}
    for(const prop of _idProps){
      Object.assign(_id, {[prop]: data[prop]});
    }
  
    return JSON.stringify(_id);
  }   
  
  
  export function desctructId(id){
    return JSON.parse(id);
  }


  export default saveResponse